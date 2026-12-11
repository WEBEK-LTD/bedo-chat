import { adminStickerImage } from '@bedo/api-client';

/**
 * Sticker previews in the dashboard, a few at a time (D-66). Each preview is its own API request, and on the hosting
 * every request that runs at the same moment starts its own server, each with its own database connections: six packs
 * asking for 72 pictures at once took the database pooler past its limit for a minute. So at most MAX_AT_ONCE
 * pictures load together, only for stickers on (or near) the screen, and each picture loads once per page.
 */
export const MAX_AT_ONCE = 3;

const loaded = new Map<string, string>();
const queue: Array<() => void> = [];
let running = 0;

function next(): void {
  while (running < MAX_AT_ONCE && queue.length > 0) {
    running += 1;
    queue.shift()!();
  }
}

/** A picture already loaded on this page, as a data URL. */
export function loadedStickerImage(id: string): string | null {
  return loaded.get(id) ?? null;
}

/**
 * Loads a sticker picture as a data URL once a slot is free. `wanted` is asked again when the turn comes, so a
 * preview that left the page meanwhile costs no request. Resolves null when not wanted or when the load failed.
 */
export function loadStickerImage(id: string, wanted: () => boolean): Promise<string | null> {
  const ready = loaded.get(id);
  if (ready) return Promise.resolve(ready);
  return new Promise((resolve) => {
    queue.push(() => {
      const done = (src: string | null) => {
        running -= 1;
        resolve(src);
        next();
      };
      const again = loaded.get(id);
      if (again) return done(again);
      if (!wanted()) return done(null);
      adminStickerImage(id).then(
        (image) => {
          const src = `data:${image.mimeType};base64,${image.data}`;
          loaded.set(id, src);
          done(src);
        },
        () => done(null),
      );
    });
    next();
  });
}
