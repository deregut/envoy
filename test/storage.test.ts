import { describe, expect, it } from 'vitest';
import { NoneStorage, R2Storage, S3Storage, selectStorage } from '../src/storage';
import { makeEnv, mockFetch } from './helpers/env';

const fakeBucket = () => {
  const m = new Map<string, { body: ArrayBuffer; ct?: string }>();
  return {
    m,
    put: async (k: string, b: any, o?: any) => void m.set(k, { body: typeof b === 'string' ? new TextEncoder().encode(b).buffer : b, ct: o?.httpMetadata?.contentType }),
    get: async (k: string) => (m.has(k) ? { arrayBuffer: async () => m.get(k)!.body, httpMetadata: { contentType: m.get(k)!.ct } } : null),
    delete: async (k: string | string[]) => void (Array.isArray(k) ? k : [k]).forEach((x) => m.delete(x)),
    list: async ({ prefix }: { prefix: string }) => ({ objects: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }),
  } as unknown as R2Bucket & { m: Map<string, unknown> };
};

const s3Env = { STORAGE_PROVIDER: 's3', STORAGE_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com', STORAGE_BUCKET: 'files', STORAGE_ACCESS_KEY_ID: 'AKID', STORAGE_SECRET_ACCESS_KEY: 'SECRET', STORAGE_REGION: 'us-west-004' };

describe('storage provider selection', () => {
  it('selects R2 when bound', () => expect(selectStorage(makeEnv({ STORAGE_PROVIDER: 'r2', BUCKET: fakeBucket() })).kind).toBe('r2'));
  it('falls back to none when R2 is selected without a binding', () => expect(selectStorage(makeEnv({ STORAGE_PROVIDER: 'r2' })).kind).toBe('none'));
  it('selects S3 when fully configured', () => {
    const s = selectStorage(makeEnv(s3Env as any));
    expect(s).toBeInstanceOf(S3Storage);
    expect(s.describe()).toEqual({ provider: 's3', endpoint: s3Env.STORAGE_ENDPOINT, bucket: 'files', region: 'us-west-004' });
  });
  it('falls back to none when S3 credentials are missing', () => expect(selectStorage(makeEnv({ ...s3Env, STORAGE_SECRET_ACCESS_KEY: '' } as any)).kind).toBe('none'));
  it('supports none and unknown values', () => {
    expect(selectStorage(makeEnv({ STORAGE_PROVIDER: 'none' }))).toBeInstanceOf(NoneStorage);
    expect(selectStorage(makeEnv({ STORAGE_PROVIDER: 'ftp' })).persistent).toBe(false);
    expect(selectStorage(makeEnv({ STORAGE_PROVIDER: ' R2 ', BUCKET: fakeBucket() })).kind).toBe('r2');
  });
});

describe('R2 storage', () => {
  it('round-trips and deletes by prefix', async () => {
    const b = fakeBucket();
    const s = new R2Storage(b);
    await s.put('users/1/a', 'x', 'text/plain');
    await s.put('users/1/b', 'y');
    await s.put('users/2/a', 'z');
    expect(new TextDecoder().decode((await s.get('users/1/a'))!.body)).toBe('x');
    expect(await s.deletePrefix('users/1/')).toBe(2);
    expect([...(b as any).m.keys()]).toEqual(['users/2/a']);
  });
});

describe('S3 storage (SigV4 via aws4fetch)', () => {
  it('signs path-style requests', async () => {
    const f = mockFetch();
    const s = new S3Storage({ endpoint: 'http://minio:9000', bucket: 'b', region: 'us-east-1', accessKeyId: 'AKID', secretAccessKey: 'S', forcePathStyle: true, fetchImpl: f.fetch });
    await s.put('users/1/my file.txt', 'hello', 'text/plain');
    const c = f.calls[0];
    expect(c.method).toBe('PUT');
    expect(c.url).toBe('http://minio:9000/b/users/1/my%20file.txt');
    expect(c.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=.*, Signature=[0-9a-f]{64}$/);
    expect(c.headers['x-amz-content-sha256']).toBeDefined();
  });
  it('supports virtual-hosted style', () => {
    const s = new S3Storage({ endpoint: 'https://s3.amazonaws.com', bucket: 'bkt', region: 'us-east-1', accessKeyId: 'a', secretAccessKey: 'b', forcePathStyle: false });
    expect(s.url('k')).toBe('https://bkt.s3.amazonaws.com/k');
  });
  it('lists and deletes by prefix, following continuation tokens', async () => {
    let page = 0;
    const f = mockFetch((url, init) => {
      if (url.includes('list-type=2')) {
        page++;
        return new Response(page === 1 ? '<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>users/1/a&amp;b</Key></Contents><NextContinuationToken>tok</NextContinuationToken></ListBucketResult>' : '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>users/1/c</Key></Contents></ListBucketResult>');
      }
      return new Response(null, { status: 204 });
    });
    const s = new S3Storage({ endpoint: 'http://minio:9000', bucket: 'b', region: 'auto', accessKeyId: 'a', secretAccessKey: 'b', forcePathStyle: true, fetchImpl: f.fetch });
    expect(await s.deletePrefix('users/1/')).toBe(2);
    expect(f.calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual(['http://minio:9000/b/users/1/a%26b', 'http://minio:9000/b/users/1/c']);
    expect(f.calls[2].url).toContain('continuation-token=tok');
  });
  it('returns null on 404 and throws on other errors', async () => {
    const s = (status: number) => new S3Storage({ endpoint: 'http://m', bucket: 'b', region: 'auto', accessKeyId: 'a', secretAccessKey: 'b', forcePathStyle: true, fetchImpl: mockFetch(() => new Response('', { status })).fetch });
    expect(await s(404).get('x')).toBeNull();
    await expect(s(500).get('x')).rejects.toThrow(/500/);
  });
});
