const enc = new TextEncoder();
const dec = new TextDecoder();

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

export function fromHex(hex: string): Uint8Array {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new Error('invalid hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export function toBase64(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

export function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const toBase64Url = (buf: ArrayBuffer | Uint8Array) =>
  toBase64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const fromBase64Url = (s: string) =>
  fromBase64(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));

/** Constant-time comparison of two strings. */
export function timingSafeEqual(a: string, b: string): boolean {
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  const n = Math.max(ab.length, bb.length);
  for (let i = 0; i < n; i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

export async function hmacSha256(key: string | Uint8Array, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey(
    'raw',
    typeof key === 'string' ? enc.encode(key) : key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return crypto.subtle.sign('HMAC', k, enc.encode(data));
}

export async function sha256Hex(data: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(data)));
}

/** Ed25519 signature verification (Discord). Uses WebCrypto — no extra deps. */
export async function verifyEd25519(publicKeyHex: string, signatureHex: string, message: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', fromHex(publicKeyHex), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, fromHex(signatureHex), enc.encode(message));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// AES-GCM encryption at rest (ENCRYPTION_KEY secret).
// ---------------------------------------------------------------------------
const PREFIX = 'enc:v1:';
const keyCache = new Map<string, Promise<CryptoKey>>();

function aesKey(secret: string): Promise<CryptoKey> {
  let p = keyCache.get(secret);
  if (!p) {
    // Accept a base64 32-byte key, otherwise derive one with SHA-256.
    p = (async () => {
      let raw: Uint8Array | null = null;
      try {
        const b = fromBase64(secret.trim());
        if (b.length === 32) raw = b;
      } catch {
        /* not base64 */
      }
      if (!raw) raw = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(secret)));
      return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    })();
    keyCache.set(secret, p);
  }
  return p;
}

export function isEncrypted(v: string): boolean {
  return v.startsWith(PREFIX);
}

export async function encryptString(secret: string, plaintext: string): Promise<string> {
  if (!secret) throw new Error('ENCRYPTION_KEY is not configured');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secret), enc.encode(plaintext));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv);
  out.set(new Uint8Array(ct), 12);
  return PREFIX + toBase64(out);
}

export async function decryptString(secret: string, value: string): Promise<string> {
  if (!isEncrypted(value)) return value;
  if (!secret) throw new Error('ENCRYPTION_KEY is not configured');
  const raw = fromBase64(value.slice(PREFIX.length));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, await aesKey(secret), raw.slice(12));
  return dec.decode(pt);
}

// ---------------------------------------------------------------------------
// Signed, expiring tokens (export links, live tickets).
// ---------------------------------------------------------------------------
export async function signToken(secret: string, payload: Record<string, unknown>, ttlSeconds: number): Promise<string> {
  const body = toBase64Url(enc.encode(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds })));
  const sig = toBase64Url(await hmacSha256('token:' + secret, body));
  return `${body}.${sig}`;
}

export async function verifyToken<T = Record<string, unknown>>(secret: string, token: string): Promise<T | null> {
  const [body, sig] = token.split('.');
  if (!body || !sig || !secret) return null;
  const expected = toBase64Url(await hmacSha256('token:' + secret, body));
  if (!timingSafeEqual(sig, expected)) return null;
  try {
    const data = JSON.parse(dec.decode(fromBase64Url(body)));
    if (typeof data.exp !== 'number' || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data as T;
  } catch {
    return null;
  }
}
