import { AwsClient } from 'aws4fetch';
import type { Env } from '../env';
import { flag } from '../config';

export interface StoredObject {
  body: ArrayBuffer;
  contentType: string | null;
}

export interface StorageProvider {
  readonly kind: 'r2' | 's3' | 'none';
  /** False when files are intentionally not persisted. */
  readonly persistent: boolean;
  put(key: string, body: ArrayBuffer | Uint8Array | string, contentType?: string): Promise<void>;
  get(key: string): Promise<StoredObject | null>;
  delete(key: string): Promise<void>;
  /** Delete every object under a prefix (GDPR). Returns number deleted. */
  deletePrefix(prefix: string): Promise<number>;
  describe(): Record<string, string>;
}

export class NoneStorage implements StorageProvider {
  readonly kind = 'none' as const;
  readonly persistent = false;
  async put(): Promise<void> {}
  async get(): Promise<StoredObject | null> {
    return null;
  }
  async delete(): Promise<void> {}
  async deletePrefix(): Promise<number> {
    return 0;
  }
  describe() {
    return { provider: 'none' };
  }
}

export class R2Storage implements StorageProvider {
  readonly kind = 'r2' as const;
  readonly persistent = true;
  constructor(private bucket: R2Bucket) {}
  async put(key: string, body: ArrayBuffer | Uint8Array | string, contentType?: string) {
    await this.bucket.put(key, body, contentType ? { httpMetadata: { contentType } } : undefined);
  }
  async get(key: string) {
    const o = await this.bucket.get(key);
    if (!o) return null;
    return { body: await o.arrayBuffer(), contentType: o.httpMetadata?.contentType ?? null };
  }
  async delete(key: string) {
    await this.bucket.delete(key);
  }
  async deletePrefix(prefix: string) {
    let n = 0;
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, cursor });
      const keys = page.objects.map((o) => o.key);
      if (keys.length) await this.bucket.delete(keys);
      n += keys.length;
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return n;
  }
  describe() {
    return { provider: 'r2', bucket: '(binding BUCKET)' };
  }
}

export interface S3Options {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  fetchImpl?: typeof fetch;
}

/** Any S3-compatible API (AWS S3, Backblaze B2, MinIO, R2's S3 API) signed with SigV4 via aws4fetch. */
export class S3Storage implements StorageProvider {
  readonly kind = 's3' as const;
  readonly persistent = true;
  private client: AwsClient;
  constructor(private o: S3Options) {
    this.client = new AwsClient({ accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey, service: 's3', region: o.region });
  }
  url(key = ''): string {
    const base = this.o.endpoint.replace(/\/+$/, '');
    const k = key.split('/').map(encodeURIComponent).join('/');
    if (this.o.forcePathStyle) return `${base}/${this.o.bucket}/${k}`;
    const u = new URL(base);
    u.hostname = `${this.o.bucket}.${u.hostname}`;
    return `${u.toString().replace(/\/+$/, '')}/${k}`;
  }
  private async send(url: string, init: RequestInit = {}) {
    const signed = await this.client.sign(url, init);
    return (this.o.fetchImpl ?? fetch)(signed);
  }
  async put(key: string, body: ArrayBuffer | Uint8Array | string, contentType?: string) {
    const r = await this.send(this.url(key), { method: 'PUT', body, headers: contentType ? { 'content-type': contentType } : {} });
    if (!r.ok) throw new Error(`S3 PUT ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
  async get(key: string) {
    const r = await this.send(this.url(key));
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`S3 GET ${r.status}`);
    return { body: await r.arrayBuffer(), contentType: r.headers.get('content-type') };
  }
  async delete(key: string) {
    const r = await this.send(this.url(key), { method: 'DELETE' });
    if (!r.ok && r.status !== 404) throw new Error(`S3 DELETE ${r.status}`);
  }
  async deletePrefix(prefix: string) {
    let n = 0;
    let token: string | undefined;
    do {
      const qs = new URLSearchParams({ 'list-type': '2', prefix });
      if (token) qs.set('continuation-token', token);
      const r = await this.send(`${this.url()}?${qs}`);
      if (!r.ok) throw new Error(`S3 LIST ${r.status}`);
      const xml = await r.text();
      const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => decodeXml(m[1]));
      for (const k of keys) await this.delete(k);
      n += keys.length;
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? decodeXml(xml.match(/<NextContinuationToken>([^<]+)</)?.[1] ?? '') : undefined;
    } while (token);
    return n;
  }
  describe() {
    return { provider: 's3', endpoint: this.o.endpoint, bucket: this.o.bucket, region: this.o.region };
  }
}

const decodeXml = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Select the storage backend from STORAGE_PROVIDER (r2 | s3 | none). Misconfiguration degrades to `none`. */
export function selectStorage(env: Env): StorageProvider {
  const kind = (env.STORAGE_PROVIDER || 'none').toLowerCase().trim();
  if (kind === 'r2') {
    if (env.BUCKET) return new R2Storage(env.BUCKET);
    console.warn('STORAGE_PROVIDER=r2 but no BUCKET binding; files will not be persisted');
    return new NoneStorage();
  }
  if (kind === 's3') {
    const missing = (['STORAGE_ENDPOINT', 'STORAGE_BUCKET', 'STORAGE_ACCESS_KEY_ID', 'STORAGE_SECRET_ACCESS_KEY'] as const).filter((k) => !env[k]);
    if (missing.length) {
      console.warn(`STORAGE_PROVIDER=s3 but missing ${missing.join(', ')}; files will not be persisted`);
      return new NoneStorage();
    }
    return new S3Storage({
      endpoint: env.STORAGE_ENDPOINT!,
      bucket: env.STORAGE_BUCKET!,
      region: env.STORAGE_REGION || 'auto',
      accessKeyId: env.STORAGE_ACCESS_KEY_ID!,
      secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY!,
      forcePathStyle: flag(env.STORAGE_FORCE_PATH_STYLE, true),
    });
  }
  if (kind !== 'none') console.warn(`unknown STORAGE_PROVIDER "${kind}"; files will not be persisted`);
  return new NoneStorage();
}

export const userPrefix = (userId: string) => `users/${userId}/`;
