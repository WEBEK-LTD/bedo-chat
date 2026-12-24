import { createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject } from 'node:crypto';
import { AES_256_KEY_BYTES, decryptAtRest, DecryptionError, encryptAtRest } from './at-rest.js';

/**
 * Sealed for one reader (D-76): the site's keys on their way to the owner's server. The reader makes a pair of keys that
 * exists only while it waits, and gives the public one away. Whoever seals makes a pair of their own for this one text,
 * and from the two (X25519) comes the key that the text is encrypted with (HKDF-SHA256, AES-256-GCM). Only the reader can
 * open it; not even the one who sealed it can.
 *
 * `purpose` is part of the key and of the encryption, so what was sealed for one thing cannot be opened as another.
 */
const PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/;

/** No I, L, O or U (Crockford's base 32), so a code that is read from a screen cannot be mistaken. */
export const CODE_LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const raw = (key: KeyObject): string => key.export({ format: 'jwk' }).x!;

function publicKeyOf(text: string): KeyObject {
  if (!PUBLIC_KEY.test(text)) throw new Error('This is not a public key');
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: text }, format: 'jwk' });
}

function sharedKey(own: KeyObject, other: KeyObject, sealer: string, reader: string, purpose: string): Buffer {
  const shared = diffieHellman({ privateKey: own, publicKey: other });
  return Buffer.from(hkdfSync('sha256', shared, `${sealer}.${reader}`, purpose, AES_256_KEY_BYTES));
}

export interface SealingKey {
  /** To give away: 43 letters, digits, dashes and underscores. */
  readonly publicKey: string;
  /** Throws a DecryptionError for whatever was not sealed for this key and this purpose. */
  open(sealed: string, purpose: string): Buffer;
}

export function newSealingKey(): SealingKey {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const reader = raw(publicKey);
  return {
    publicKey: reader,
    open(sealed, purpose) {
      const [sealer, text, ...more] = sealed.split('.');
      if (!sealer || !text || more.length > 0) throw new DecryptionError();
      let key: Buffer;
      try {
        key = sharedKey(privateKey, publicKeyOf(sealer), sealer, reader, purpose);
      } catch {
        throw new DecryptionError();
      }
      return decryptAtRest(key, text, purpose);
    },
  };
}

/** Throws when that is not a public key. */
export function sealFor(publicKey: string, text: Buffer, purpose: string): string {
  const reader = publicKeyOf(publicKey);
  const own = generateKeyPairSync('x25519');
  const sealer = raw(own.publicKey);
  return `${sealer}.${encryptAtRest(sharedKey(own.privateKey, reader, sealer, publicKey, purpose), text, purpose)}`;
}

/**
 * A public key as a short code, as 7K3M-9XQD-VT2P. Both sides make it from the key that they have, and a person compares
 * the two: so nobody on the way can have put another key in its place.
 */
export function codeOfKey(publicKey: string): string {
  return Array.from(createHash('sha256').update(`bedo code of a key v1 ${publicKey}`).digest().subarray(0, 12), (byte) => CODE_LETTERS[byte % 32])
    .join('')
    .replace(/(.{4})(?=.)/g, '$1-');
}
