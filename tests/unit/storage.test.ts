import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  awsEncode,
  mediaStorage,
  privateStorage,
  s3Storage,
  signV4,
  StorageError,
  StorageNotFoundError,
  storageDriver,
} from '../../src/server/storage';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

// Vektor resmi AWS SigV4 test suite (botocore tests/unit/auth/aws4_testsuite).
const SUITE = {
  host: 'example.amazonaws.com',
  amzDate: '20150830T123600Z',
  region: 'us-east-1',
  service: 'service',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
};

describe('SigV4', () => {
  it('get-vanilla', () => {
    const { authorization } = signV4({ ...SUITE, method: 'GET', path: '/', payloadHash: sha('') });
    expect(authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
  });

  it('post-x-www-form-urlencoded', () => {
    const { authorization } = signV4({
      ...SUITE,
      method: 'POST',
      path: '/',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      payloadHash: sha('Param1=value1'),
    });
    expect(authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a',
    );
  });

  it('pengodean path ala AWS', () => {
    expect(awsEncode('media/a b(1)!.webp', true)).toBe('media/a%20b%281%29%21.webp');
    expect(awsEncode('a/b')).toBe('a%2Fb');
  });
});

describe('s3Storage (R2)', () => {
  const config = {
    endpoint: 'https://akun.r2.cloudflarestorage.com',
    bucket: 'arunika-media',
    accessKeyId: 'AKID',
    secretAccessKey: 'kunci-rahasia-uji',
  };
  const fake = (status: number, body = '') => {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(status === 204 ? null : body, { status });
    }) as unknown as typeof fetch;
    return { calls, impl };
  };
  const at = () => new Date('2026-12-03T04:00:00Z');

  it('PUT: path-style, bertanda tangan, content-type ikut', async () => {
    const f = fake(200);
    await s3Storage(config, f.impl, at).put('media/x.webp', Buffer.from('isi'), 'image/webp');
    expect(f.calls[0]!.url).toBe(
      'https://akun.r2.cloudflarestorage.com/arunika-media/media/x.webp',
    );
    const h = f.calls[0]!.init.headers as Record<string, string>;
    expect(f.calls[0]!.init.method).toBe('PUT');
    expect(h['content-type']).toBe('image/webp');
    expect(h['x-amz-content-sha256']).toBe(sha('isi'));
    expect(h['x-amz-date']).toBe('20261203T040000Z');
    expect(h.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKID\/20261203\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(JSON.stringify(h)).not.toContain('kunci-rahasia-uji');
  });

  it('GET 404 menjadi StorageNotFoundError; galat lain tanpa rahasia', async () => {
    await expect(s3Storage(config, fake(404).impl, at).get('media/x.webp')).rejects.toBeInstanceOf(
      StorageNotFoundError,
    );
    const err = await s3Storage(config, fake(403).impl, at)
      .put('media/x.webp', Buffer.from('a'), 'image/webp')
      .then(
        () => null,
        (e: unknown) => e as Error,
      );
    expect(err).toBeInstanceOf(StorageError);
    expect(err!.message).not.toContain('kunci-rahasia-uji');
  });

  it('GET mengembalikan isi; DELETE 404 dianggap berhasil', async () => {
    expect(String(await s3Storage(config, fake(200, 'halo').impl, at).get('media/x.webp'))).toBe(
      'halo',
    );
    await s3Storage(config, fake(404).impl, at).delete('media/x.webp');
  });

  it('menolak kunci yang keluar dari wadah', async () => {
    const s = s3Storage(config, fake(200).impl, at);
    for (const key of ['', '/abs', 'media/../x', './x']) {
      await expect(s.put(key, Buffer.from('a'), 'image/webp')).rejects.toThrow('tidak valid');
    }
  });
});

describe('pemilihan driver', () => {
  it('bawaan local; r2 butuh semua variabel; nilai lain ditolak', () => {
    expect(storageDriver({})).toBe('local');
    expect(storageDriver({ STORAGE_DRIVER: ' R2 ' })).toBe('r2');
    expect(() => storageDriver({ STORAGE_DRIVER: 's4' })).toThrow(StorageError);
    expect(() => mediaStorage({ STORAGE_DRIVER: 'r2', R2_ACCOUNT_ID: 'a' })).toThrow(
      /R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_MEDIA/,
    );
    const env = {
      STORAGE_DRIVER: 'r2',
      R2_ACCOUNT_ID: 'a',
      R2_ACCESS_KEY_ID: 'b',
      R2_SECRET_ACCESS_KEY: 'c',
      R2_BUCKET_PRIVATE: 'p',
      R2_BUCKET_MEDIA: 'm',
    };
    expect(() => privateStorage(env)).not.toThrow();
    expect(() => mediaStorage(env)).not.toThrow();
  });
});

describe('mediaUrl', () => {
  it('media/ dan foto/ dari PUBLIC_MEDIA_BASE bila ada, selain itu lewat rute situs', async () => {
    const { mediaUrl } = await import('../../src/lib/photo');
    const before = process.env.PUBLIC_MEDIA_BASE;
    try {
      delete process.env.PUBLIC_MEDIA_BASE;
      expect(mediaUrl('media/2026/a.webp')).toBe('/media/2026/a.webp');
      expect(mediaUrl('foto/kawah-ijen.webp')).toBe('/foto/kawah-ijen.webp');
      process.env.PUBLIC_MEDIA_BASE = 'https://media.contoh.id/';
      expect(mediaUrl('media/2026/a.webp')).toBe('https://media.contoh.id/media/2026/a.webp');
      expect(mediaUrl('foto/kawah-ijen.webp')).toBe('https://media.contoh.id/foto/kawah-ijen.webp');
    } finally {
      if (before === undefined) delete process.env.PUBLIC_MEDIA_BASE;
      else process.env.PUBLIC_MEDIA_BASE = before;
    }
  });
});
