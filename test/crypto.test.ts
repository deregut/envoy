import { describe, expect, it } from 'vitest';
import { decryptString, encryptString, isEncrypted, signToken, timingSafeEqual, verifyToken } from '../src/util/crypto';
import { escapeHtml, isValidLangCode, safeFileName } from '../src/util/sanitize';

describe('AES-GCM at rest', () => {
  const key = Buffer.alloc(32, 1).toString('base64');
  it('round-trips with random IVs', async () => {
    const a = await encryptString(key, 'sk-secret 正體中文');
    const b = await encryptString(key, 'sk-secret 正體中文');
    expect(isEncrypted(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(await decryptString(key, a)).toBe('sk-secret 正體中文');
  });
  it('accepts passphrase keys and fails with the wrong key', async () => {
    const c = await encryptString('a passphrase', 'x');
    expect(await decryptString('a passphrase', c)).toBe('x');
    await expect(decryptString('another', c)).rejects.toThrow();
  });
  it('passes plaintext through and refuses to encrypt without a key', async () => {
    expect(await decryptString(key, 'plain')).toBe('plain');
    await expect(encryptString('', 'x')).rejects.toThrow(/ENCRYPTION_KEY/);
  });
});

describe('signed tokens', () => {
  it('verifies, expires and detects tampering', async () => {
    const tok = await signToken('s', { uid: 'u1' }, 60);
    expect((await verifyToken<{ uid: string }>('s', tok))!.uid).toBe('u1');
    expect(await verifyToken('other', tok)).toBeNull();
    expect(await verifyToken('s', tok.slice(0, -2) + 'xx')).toBeNull();
    expect(await verifyToken('s', await signToken('s', { uid: 'u1' }, -1))).toBeNull();
    expect(await verifyToken('s', 'garbage')).toBeNull();
  });
});

describe('sanitizing helpers', () => {
  it('escape and validate', () => {
    expect(escapeHtml('<img src=x onerror="a">')).toBe('&lt;img src=x onerror=&quot;a&quot;&gt;');
    expect(safeFileName('../../etc/passwd')).toBe('passwd');
    expect(safeFileName('報告 (1).pdf')).toBe('報告_1_.pdf');
    expect(isValidLangCode('zh-Hant-TW')).toBe(true);
    expect(isValidLangCode('../x')).toBe(false);
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
  });
});
