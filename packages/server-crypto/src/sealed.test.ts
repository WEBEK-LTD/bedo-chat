import { describe, expect, it } from 'vitest';
import { codeOfKey, DecryptionError, newSealingKey, sealFor } from './index.js';

const PURPOSE = 'a test';
const TEXT = Buffer.from(JSON.stringify({ KEY: 'fake-value-for-tests مفتاح' }), 'utf8');

describe('a text sealed for one reader (X25519, HKDF, AES-256-GCM)', () => {
  it('can be opened by that reader, and by nobody else', () => {
    const reader = newSealingKey();
    expect(reader.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const sealed = sealFor(reader.publicKey, TEXT, PURPOSE);
    expect(sealed).not.toContain('fake-value');
    expect(reader.open(sealed, PURPOSE).equals(TEXT)).toBe(true);
    expect(() => newSealingKey().open(sealed, PURPOSE)).toThrow(DecryptionError);
  });

  it('is another one every time', () => {
    const { publicKey } = newSealingKey();
    expect(sealFor(publicKey, TEXT, PURPOSE)).not.toBe(sealFor(publicKey, TEXT, PURPOSE));
  });

  it('is not opened when anything about it was changed', () => {
    const reader = newSealingKey();
    const sealed = sealFor(reader.publicKey, TEXT, PURPOSE);
    const [sealer, text] = sealed.split('.') as [string, string];
    const bytes = Buffer.from(text, 'base64');
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    const wrong = [`${sealer}.${bytes.toString('base64')}`, `${newSealingKey().publicKey}.${text}`, text, `${sealer}.`, `${sealed}.x`, `${'A'.repeat(43)}.${text}`, ''];
    for (const one of wrong) expect(() => reader.open(one, PURPOSE), one.slice(0, 50)).toThrow(DecryptionError);
    expect(() => reader.open(sealed, 'another thing')).toThrow(DecryptionError);
  });

  it('is not made for what is not a public key', () => {
    // The last one is a point with which every pair of keys comes to the same secret.
    for (const wrong of ['', 'short', `${newSealingKey().publicKey}=`, 'ü'.repeat(43), 'A'.repeat(43)]) expect(() => sealFor(wrong, TEXT, PURPOSE), wrong).toThrow();
  });

  it('has a short code for its key, which both sides can compare', () => {
    const { publicKey } = newSealingKey();
    expect(codeOfKey(publicKey)).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){2}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(codeOfKey(publicKey)).toBe(codeOfKey(publicKey));
    expect(codeOfKey(newSealingKey().publicKey)).not.toBe(codeOfKey(publicKey));
  });
});
