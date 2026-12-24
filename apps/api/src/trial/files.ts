import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { type MediaBucket, MediaStorage, type ObjectHead } from '../storage/media-storage.js';
import { PROFILE_PHOTO_BUCKET, ProfilePhotoStorage, type StoredObject } from '../storage/profile-photo-storage.js';

/**
 * D-73: photos and files in the trial on the owner's server. They are read from the newest copy (bedo-copy keeps each one
 * under its MD5 and a list with their names) and never changed there. What is uploaded in the trial goes into a folder of
 * its own. Nothing here talks to Supabase.
 */

/** The address the visitor is using, such as https://something.trycloudflare.com: links have to lead back to it. */
export const visitorOrigin = new AsyncLocalStorage<string>();

export const TRIAL_FILES_PATH = '/trial/files/';
const LONGEST_UPLOAD_BYTES = 512 * 1024 * 1024;
const NEVER = 4_102_444_800;

interface KeptFile {
  file: string;
  size: number;
  type: string;
}

/** What a link allows: reading (or, with `write`, storing) one object until a time. */
interface Grant {
  bucket: string;
  name: string;
  until: number;
  write?: true;
  download?: string | true;
}

export interface TrialFilesOptions {
  /** The copy's list of photos and files (bedo_<date>_<time>.files); null when it has none. */
  list: string | null;
  /** Where bedo-copy keeps them. */
  kept: string;
  /** Where the trial's own uploads go. */
  uploads: string;
  /** Signs the links. */
  secret: string;
}

export class TrialFiles {
  private readonly copied = new Map<string, KeptFile>();
  private readonly removed = new Set<string>();

  constructor(private readonly options: TrialFilesOptions) {}

  /** Reads the copy's list. Returns how many objects it names. */
  async load(): Promise<number> {
    await mkdir(this.options.uploads, { recursive: true, mode: 0o700 });
    if (!this.options.list) return 0;
    for (const line of (await readFile(this.options.list, 'utf8')).split('\n')) {
      if (!line) continue;
      const [size, md5, place, record] = line.split('\t') as [string, string, string, string];
      if (md5 === '-') continue;
      const { bucket, name } = JSON.parse(place) as { bucket: string; name: string };
      const { metadata } = JSON.parse(record) as { metadata?: { mimetype?: string } | null };
      this.copied.set(`${bucket}/${name}`, {
        file: path.join(this.options.kept, md5.slice(0, 2), md5),
        size: Number(size),
        type: metadata?.mimetype ?? 'application/octet-stream',
      });
    }
    return this.copied.size;
  }

  private upload(bucket: string, name: string): string {
    return path.join(this.options.uploads, createHash('sha256').update(`${bucket}/${name}`).digest('hex'));
  }

  async find(bucket: string, name: string): Promise<KeptFile | null> {
    const key = `${bucket}/${name}`;
    if (this.removed.has(key)) return null;
    const copied = this.copied.get(key);
    if (copied) {
      const there = await stat(copied.file).catch(() => null);
      return there ? { ...copied, size: there.size } : null;
    }
    const file = this.upload(bucket, name);
    const [there, type] = await Promise.all([stat(file).catch(() => null), readFile(`${file}.type`, 'utf8').catch(() => 'application/octet-stream')]);
    return there ? { file, size: there.size, type } : null;
  }

  /** Stores a new object. Like Supabase, it never replaces one. */
  async store(bucket: string, name: string, type: string, body: Buffer | AsyncIterable<Buffer>): Promise<'stored' | 'exists' | 'too large'> {
    if (await this.find(bucket, name)) return 'exists';
    const file = this.upload(bucket, name);
    const arriving = `${file}.${process.hrtime.bigint()}.part`;
    try {
      if (Buffer.isBuffer(body)) {
        await writeFile(arriving, body, { mode: 0o600 });
      } else {
        const target = await open(arriving, 'wx', 0o600);
        try {
          let size = 0;
          for await (const chunk of body) {
            size += chunk.length;
            if (size > LONGEST_UPLOAD_BYTES) return 'too large';
            await target.write(chunk);
          }
        } finally {
          await target.close();
        }
      }
      await writeFile(`${file}.type`, type, { mode: 0o600 });
      await link(arriving, file);
      this.removed.delete(`${bucket}/${name}`);
      return 'stored';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
      throw error;
    } finally {
      await rm(arriving, { force: true });
    }
  }

  /** The trial forgets an object. In the copy it stays. */
  async remove(bucket: string, name: string): Promise<void> {
    this.removed.add(`${bucket}/${name}`);
    if (!this.copied.has(`${bucket}/${name}`)) await rm(this.upload(bucket, name), { force: true });
  }

  link(grant: Omit<Grant, 'until'> & { seconds?: number }): string {
    const { seconds, ...rest } = grant;
    const until = seconds === undefined ? NEVER : Math.floor(Date.now() / 1000) + seconds;
    const text = Buffer.from(JSON.stringify({ ...rest, until } satisfies Grant)).toString('base64url');
    return `${visitorOrigin.getStore() ?? ''}${TRIAL_FILES_PATH}${text}.${this.sign(text)}`;
  }

  private sign(text: string): string {
    return createHmac('sha256', this.options.secret).update(`bedo trial file v1:${text}`).digest('base64url');
  }

  private read(token: string): Grant | null {
    const [text = '', signature = ''] = token.split('.');
    const expected = Buffer.from(this.sign(text));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    const grant = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as Grant;
    return grant.until > Date.now() / 1000 ? grant : null;
  }

  /** Answers a link of link(). */
  async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://trial');
    const grant = this.read(url.pathname.slice(TRIAL_FILES_PATH.length));
    const refuse = (status: number) => void response.writeHead(status, { 'content-length': 0, connection: 'close' }).end();
    if (!grant) return refuse(403);
    if (request.method === 'PUT' && grant.write) {
      const outcome = await this.store(grant.bucket, grant.name, String(request.headers['content-type'] ?? 'application/octet-stream'), request);
      if (outcome !== 'stored') return refuse(outcome === 'exists' ? 409 : 413);
      return void response.writeHead(200, { 'content-type': 'application/json', 'content-length': 2 }).end('{}');
    }
    if ((request.method !== 'GET' && request.method !== 'HEAD') || grant.write) return refuse(405);
    const found = await this.find(grant.bucket, grant.name);
    if (!found) return refuse(404);
    const headers: Record<string, string | number> = {
      'content-type': found.type,
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=3600',
      // Files have the pages' address here, and not one of their own as at Supabase: opened by itself, a file runs nothing.
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; media-src 'self'; img-src 'self'; sandbox",
      'x-content-type-options': 'nosniff',
    };
    const download = url.searchParams.get('download') ?? (grant.download === true ? '' : grant.download);
    if (download !== undefined && download !== null) {
      headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(download || grant.name.split('/').at(-1)!)}`;
    }
    // Browsers play sound and video in parts.
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '');
    let [start, end] = [0, found.size - 1];
    if (range && (range[1] || range[2])) {
      if (range[1]) [start, end] = [Number(range[1]), range[2] ? Math.min(Number(range[2]), found.size - 1) : found.size - 1];
      else start = Math.max(0, found.size - Number(range[2]));
      if (start > end) return void response.writeHead(416, { 'content-range': `bytes */${found.size}`, 'content-length': 0 }).end();
      headers['content-range'] = `bytes ${start}-${end}/${found.size}`;
    }
    headers['content-length'] = Math.max(0, end - start + 1);
    response.writeHead(headers['content-range'] ? 206 : 200, headers);
    if (request.method === 'HEAD' || found.size === 0) return void response.end();
    await pipeline(createReadStream(found.file, { start, end }), response).catch(() => undefined); // the visitor went away
  }

  /** The first bytes of an object. */
  async head(bucket: string, name: string, bytes: number): Promise<ObjectHead | null> {
    const found = await this.find(bucket, name);
    if (!found) return null;
    const source = await open(found.file, 'r');
    try {
      const head = Buffer.alloc(Math.min(bytes, found.size));
      const { bytesRead } = await source.read(head, 0, head.length, 0);
      return { size: found.size, head: head.subarray(0, bytesRead) };
    } finally {
      await source.close();
    }
  }
}

export class TrialMediaStorage extends MediaStorage {
  readonly enabled = true;

  constructor(private readonly files: TrialFiles) {
    super();
  }

  async createUpload(bucket: MediaBucket, name: string, contentType: string) {
    return { url: this.files.link({ bucket, name, write: true, seconds: 7200 }), headers: { 'content-type': contentType, 'x-upsert': 'false' } };
  }

  head(bucket: MediaBucket, name: string, bytes: number): Promise<ObjectHead | null> {
    return this.files.head(bucket, name, bytes);
  }

  async put(bucket: MediaBucket, name: string, body: Buffer, contentType: string): Promise<void> {
    const outcome = await this.files.store(bucket, name, contentType, body);
    if (outcome !== 'stored') throw new Error(`Could not store the file (${outcome})`);
  }

  async remove(bucket: MediaBucket, names: string[]): Promise<void> {
    for (const name of names) await this.files.remove(bucket, name);
  }

  async signedUrls(bucket: MediaBucket, names: string[], seconds: number, download?: string | true): Promise<string[]> {
    return names.map((name) => this.files.link({ bucket, name, seconds, ...(download === undefined ? {} : { download }) }));
  }

  async signedLinks(bucket: string, names: string[], seconds: number): Promise<Array<string | null>> {
    return Promise.all(names.map(async (name) => ((await this.files.find(bucket, name)) ? this.files.link({ bucket, name, seconds }) : null)));
  }

  publicUrl(bucket: MediaBucket, name: string): string {
    return this.files.link({ bucket, name });
  }
}

export class TrialPhotoStorage extends ProfilePhotoStorage {
  readonly enabled = true;

  constructor(private readonly files: TrialFiles) {
    super();
  }

  async createUpload(name: string, contentType: string) {
    return { url: this.files.link({ bucket: PROFILE_PHOTO_BUCKET, name, write: true, seconds: 7200 }), headers: { 'content-type': contentType } };
  }

  read(name: string): Promise<StoredObject | null> {
    return this.files.head(PROFILE_PHOTO_BUCKET, name, 16);
  }

  remove(name: string): Promise<void> {
    return this.files.remove(PROFILE_PHOTO_BUCKET, name);
  }

  async signedUrl(name: string, seconds: number): Promise<string> {
    return this.files.link({ bucket: PROFILE_PHOTO_BUCKET, name, seconds });
  }
}
