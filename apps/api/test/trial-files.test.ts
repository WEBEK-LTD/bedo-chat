import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TRIAL_FILES_PATH, TrialFiles, TrialMediaStorage, TrialPhotoStorage, visitorOrigin } from '../src/trial/files.js';

/** D-73: photos and files in the trial come from the copy (as bedo-copy leaves them), and the copy never changes. */
const md5 = (body: Buffer) => createHash('md5').update(body).digest('hex');
const VIDEO = Buffer.from(Array.from({ length: 1000 }, (_, index) => index % 256));
const PHOTO = Buffer.from('a profile photo');
const ORIGIN = 'https://a-trial.example';

let folder: string;
let files: TrialFiles;
let media: TrialMediaStorage;
let photos: TrialPhotoStorage;
let server: http.Server;

const line = (body: Buffer, bucket: string, name: string, mimetype: string, sum = md5(body)) =>
  `${body.length}\t${sum}\t${JSON.stringify({ bucket, name })}\t${JSON.stringify({ name, metadata: { mimetype, size: body.length } })}`;

async function keep(body: Buffer) {
  await mkdir(`${folder}/kept/${md5(body).slice(0, 2)}`, { recursive: true });
  await writeFile(`${folder}/kept/${md5(body).slice(0, 2)}/${md5(body)}`, body);
}

/** A link as the pages get it, asked for as a browser does. */
function ask(link: string, options: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  expect(link.startsWith(`${ORIGIN}${TRIAL_FILES_PATH}`)).toBe(true);
  return new Promise((resolve, reject) => {
    const request = http.request({ port: (server.address() as AddressInfo).port, path: link.slice(ORIGIN.length), method: options.method ?? 'GET', headers: options.headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.end(options.body);
  });
}
const here = <T>(run: () => Promise<T>): Promise<T> => visitorOrigin.run(ORIGIN, run);

beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'bedo-trial-files-'));
  await keep(VIDEO);
  await keep(PHOTO);
  await writeFile(
    `${folder}/list.files`,
    [
      line(VIDEO, 'chat-media', 'chat/1/clip with "quotes" and\ttab.mp4', 'video/mp4'),
      line(PHOTO, 'profile-photos', 'users/1/a.webp', 'image/webp'),
      line(Buffer.from('never fetched'), 'chat-media', 'lost.jpg', 'image/jpeg'),
      line(Buffer.from('no sum'), 'chat-media', 'nosum.jpg', 'image/jpeg', '-'),
      '',
    ].join('\n'),
  );
  files = new TrialFiles({ list: `${folder}/list.files`, kept: `${folder}/kept`, uploads: `${folder}/uploads`, secret: 'a secret of the trial' });
  expect(await files.load()).toBe(3);
  media = new TrialMediaStorage(files);
  photos = new TrialPhotoStorage(files);
  server = http.createServer((request, response) => void files.serve(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await rm(folder, { recursive: true, force: true });
});

describe('photos and files in the trial (D-73)', () => {
  it('shows what is in the copy, under links that lead back to the address of the trial', async () => {
    const [video] = await here(() => media.signedUrls('chat-media', ['chat/1/clip with "quotes" and\ttab.mp4'], 300));
    const answer = await ask(video!);
    expect(answer.status).toBe(200);
    expect(answer.body.equals(VIDEO)).toBe(true);
    expect(answer.headers).toMatchObject({ 'content-type': 'video/mp4', 'content-length': '1000', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' });
    // It has the pages' address, so a file must not be able to run anything there.
    expect(answer.headers['content-security-policy']).toMatch(/default-src 'none'.*sandbox$/);
    const photo = await ask(await here(() => photos.signedUrl('users/1/a.webp', 300)));
    expect([photo.body.toString(), photo.headers['content-type']]).toEqual(['a profile photo', 'image/webp']);
    const head = await ask(video!, { method: 'HEAD' });
    expect([head.status, head.headers['content-length'], head.body.length]).toEqual([200, '1000', 0]);
    expect(await photos.read('users/1/a.webp')).toEqual({ size: PHOTO.length, head: PHOTO.subarray(0, 16) });
    expect(await media.head('chat-media', 'chat/1/clip with "quotes" and\ttab.mp4', 4)).toEqual({ size: 1000, head: VIDEO.subarray(0, 4) });
  });

  it('gives parts of a video, as browsers ask for them', async () => {
    const [video] = await here(() => media.signedUrls('chat-media', ['chat/1/clip with "quotes" and\ttab.mp4'], 300));
    const part = async (range: string) => {
      const { status, headers, body } = await ask(video!, { headers: { range } });
      return [status, headers['content-range'], headers['content-length'], status === 206 ? body[0] : null];
    };
    expect(await part('bytes=0-1')).toEqual([206, 'bytes 0-1/1000', '2', 0]);
    expect(await part('bytes=10-')).toEqual([206, 'bytes 10-999/1000', '990', 10]);
    expect(await part('bytes=990-5000')).toEqual([206, 'bytes 990-999/1000', '10', VIDEO[990]]);
    expect(await part('bytes=-5')).toEqual([206, 'bytes 995-999/1000', '5', VIDEO[995]]);
    expect(await part('bytes=1000-')).toEqual([416, 'bytes */1000', '0', null]);
    // What is not understood is not a part.
    expect(await part('bytes=-')).toEqual([200, undefined, '1000', null]);
  });

  it('gives a file its name for saving', async () => {
    const [named] = await here(() => media.signedUrls('chat-media', ['chat/1/clip with "quotes" and\ttab.mp4'], 300, 'درس 1.mp4'));
    expect((await ask(named!)).headers['content-disposition']).toBe(`attachment; filename*=UTF-8''${encodeURIComponent('درس 1.mp4')}`);
    const [unnamed] = await here(() => media.signedUrls('profile-photos' as 'chat-media', ['users/1/a.webp'], 300, true));
    expect((await ask(unnamed!)).headers['content-disposition']).toBe("attachment; filename*=UTF-8''a.webp");
  });

  it('opens nothing but what a link says, for as long as it says', async () => {
    const [video, lost] = (await here(() => media.signedUrls('chat-media', ['chat/1/clip with "quotes" and\ttab.mp4', 'lost.jpg'], 300))) as [string, string];
    expect((await ask(lost)).status).toBe(404);
    const [text, signature] = video.slice(`${ORIGIN}${TRIAL_FILES_PATH}`.length).split('.') as [string, string];
    const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(text, 'base64url').toString()), name: '../list.files' })).toString('base64url');
    for (const token of [`${other}.${signature}`, `${text}.${signature.slice(1)}`, text, '', '.']) {
      expect((await ask(`${ORIGIN}${TRIAL_FILES_PATH}${token}`)).status).toBe(403);
    }
    expect((await ask(video, { method: 'DELETE' })).status).toBe(405);
    expect((await ask(video, { method: 'PUT', body: Buffer.from('x') })).status).toBe(405);
    vi.useFakeTimers({ now: Date.now() + 301_000, toFake: ['Date'] });
    try {
      expect((await ask(video)).status).toBe(403);
    } finally {
      vi.useRealTimers();
    }
    expect(await here(() => media.signedLinks('chat-media', ['chat/1/clip with "quotes" and\ttab.mp4', 'lost.jpg', 'nosum.jpg'], 60))).toEqual([expect.stringContaining(ORIGIN), null, null]);
  });

  it('stores what is sent in the trial in a place of its own, once, and never touches the copy', async () => {
    const before = await readdir(`${folder}/kept`, { recursive: true });
    const upload = await here(() => media.createUpload('chat-media', 'new/1.png', 'image/png'));
    const put = (body: string) => ask(upload.url, { method: 'PUT', headers: upload.headers, body: Buffer.from(body) });
    expect((await put('the first')).status).toBe(200);
    expect((await put('the second')).status).toBe(409);
    expect((await ask(upload.url)).status).toBe(405);
    const [link] = await here(() => media.signedUrls('chat-media', ['new/1.png'], 300));
    const stored = await ask(link!);
    expect([stored.body.toString(), stored.headers['content-type']]).toEqual(['the first', 'image/png']);
    // An object of the copy cannot be replaced.
    const over = await here(() => photos.createUpload('users/1/a.webp', 'image/webp'));
    expect((await ask(over.url, { method: 'PUT', body: Buffer.from('mine') })).status).toBe(409);
    await expect(media.put('chat-media', 'new/1.png', Buffer.from('x'), 'image/png')).rejects.toThrow('exists');

    // Removing: the trial forgets it, and in the copy it stays.
    await photos.remove('users/1/a.webp');
    expect(await photos.read('users/1/a.webp')).toBeNull();
    await media.remove('chat-media', ['new/1.png', 'never there']);
    expect((await ask(link!)).status).toBe(404);
    expect(await readdir(`${folder}/kept`, { recursive: true })).toEqual(before);
    expect(await readFile(`${folder}/kept/${md5(PHOTO).slice(0, 2)}/${md5(PHOTO)}`, 'utf8')).toBe('a profile photo');
    // Nothing half-stored is left behind.
    expect((await readdir(`${folder}/uploads`)).filter((name) => name.endsWith('.part'))).toEqual([]);
  });

  it('works for a copy without photos and files', async () => {
    const none = new TrialFiles({ list: null, kept: `${folder}/kept`, uploads: `${folder}/uploads-2`, secret: 's' });
    expect(await none.load()).toBe(0);
    expect(await none.find('chat-media', 'lost.jpg')).toBeNull();
  });
});
