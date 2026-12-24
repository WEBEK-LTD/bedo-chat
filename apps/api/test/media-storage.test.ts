import type { ApiEnv } from '@bedo/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SupabaseMediaStorage } from '../src/storage/media-storage.js';

/** The signed links the API asks Supabase Storage for: many files with one request, as Supabase answers it. */
describe('signed links to stored files', () => {
  const storage = new SupabaseMediaStorage({ SUPABASE_URL: 'https://files.bedo.test/', SUPABASE_SERVICE_ROLE_KEY: 'server-key-for-tests' } as ApiEnv);
  const requests: Array<{ url: string; body: unknown; authorization: string | null }> = [];

  /** Supabase signs what exists, says "error" for the rest, and may answer in another order. */
  const answering = (existing: string[], status = 200) =>
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { paths: string[]; expiresIn: number };
      requests.push({ url, body, authorization: new Headers(init.headers).get('authorization') });
      const items = body.paths.map((path) =>
        existing.includes(path)
          ? { error: null, path, signedURL: `/object/sign/chat-media/${encodeURI(path)}?token=${path.length}` }
          : { error: 'Either the object does not exist or you do not have access to it', path, signedURL: null },
      );
      return new Response(JSON.stringify(items.reverse()), { status });
    });

  afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
  });

  it('come in the order asked for, with null for a file that is not there', async () => {
    answering(['a/one.jpg', 'b/صورة.png']);
    expect(await storage.signedLinks('chat-media', ['b/صورة.png', 'gone', 'a/one.jpg'], 600)).toEqual([
      `https://files.bedo.test/storage/v1/object/sign/chat-media/${encodeURI('b/صورة.png')}?token=10`,
      null,
      'https://files.bedo.test/storage/v1/object/sign/chat-media/a/one.jpg?token=9',
    ]);
    expect(requests).toEqual([
      { url: 'https://files.bedo.test/storage/v1/object/sign/chat-media', body: { expiresIn: 600, paths: ['b/صورة.png', 'gone', 'a/one.jpg'] }, authorization: 'Bearer server-key-for-tests' },
    ]);
  });

  it('for people are all there or fail, and can name the file they save', async () => {
    answering(['a/one.jpg']);
    expect(await storage.signedUrls('chat-media', ['a/one.jpg'], 60)).toEqual(['https://files.bedo.test/storage/v1/object/sign/chat-media/a/one.jpg?token=9']);
    expect(await storage.signedUrls('chat-media', ['a/one.jpg'], 60, true)).toEqual(['https://files.bedo.test/storage/v1/object/sign/chat-media/a/one.jpg?token=9&download=']);
    expect(await storage.signedUrls('chat-media', ['a/one.jpg'], 60, 'my file.jpg')).toEqual(['https://files.bedo.test/storage/v1/object/sign/chat-media/a/one.jpg?token=9&download=my%20file.jpg']);
    await expect(storage.signedUrls('chat-media', ['a/one.jpg', 'gone'], 60)).rejects.toThrow('did not sign every URL');
  });

  it('ask nothing for no files, and fail when storage does', async () => {
    answering([], 503);
    expect(await storage.signedLinks('chat-media', [], 60)).toEqual([]);
    expect(await storage.signedUrls('chat-media', [], 60)).toEqual([]);
    expect(requests).toEqual([]);
    await expect(storage.signedLinks('chat-media', ['a'], 60)).rejects.toThrow('Could not sign download URLs (503)');
  });
});
