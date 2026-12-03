import { createHash, createHmac } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Penyimpanan objek, dua wadah terpisah:
 *  - PRIVAT (`privateStorage`): bukti bayar. Tidak pernah tersaji langsung; hanya dibaca lewat rute yang memeriksa izin.
 *  - MEDIA (`mediaStorage`): foto Pustaka Media yang tampil di situs (publik), kuncinya berawalan `media/`.
 *
 * Driver dipilih lewat `STORAGE_DRIVER`:
 *  - `local` (bawaan): disk server. Privat di `UPLOAD_DIR` (bawaan ./uploads), media di `MEDIA_DIR` (bawaan
 *    <UPLOAD_DIR>/public), disajikan lewat rute /media/... Cocok untuk VPS dengan volume tetap.
 *  - `r2`: Cloudflare R2 (API kompatibel S3, ditandatangani SigV4 tanpa dependensi). Dua bucket: privat dan media.
 *    Cocok untuk hosting tanpa disk tetap (server gratis). Bila bucket media dibuat publik (domain r2.dev atau domain
 *    sendiri), isi `PUBLIC_MEDIA_BASE` agar foto diambil langsung dari R2; tanpa itu foto tetap tersaji lewat /media.
 * Kunci rahasia tidak pernah dicetak, termasuk di pesan galat.
 */
export interface ObjectStorage {
  put(key: string, data: Buffer, mime: string): Promise<void>;
  /** Melempar `StorageNotFoundError` bila objek tidak ada. */
  get(key: string): Promise<Buffer>;
  /** Tidak melempar bila objek sudah tidak ada. */
  delete(key: string): Promise<void>;
}

export class StorageNotFoundError extends Error {
  constructor() {
    super('Objek tidak ditemukan');
    this.name = 'StorageNotFoundError';
  }
}

export class StorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageError';
  }
}

export function localStorage(dir: string = process.env.UPLOAD_DIR ?? './uploads'): ObjectStorage {
  const root = path.resolve(dir);
  // Kunci dibuat aplikasi (tanpa input pengguna), tetapi tetap dipagari agar tidak bisa keluar dari root.
  const resolveKey = (key: string) => {
    const full = path.resolve(root, key);
    if (full === root || !full.startsWith(root + path.sep))
      throw new Error('Kunci penyimpanan tidak valid');
    return full;
  };
  return {
    async put(key, data) {
      const file = resolveKey(key);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, data);
    },
    async get(key) {
      try {
        return await readFile(resolveKey(key));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new StorageNotFoundError();
        throw e;
      }
    },
    async delete(key) {
      await rm(resolveKey(key), { force: true });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// AWS Signature Version 4 (dipakai R2). Diuji terhadap test suite resmi AWS (tests/unit/storage.test.ts).

const sha256Hex = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) =>
  createHmac('sha256', key).update(data).digest();

/** Pengodean URI ala AWS: semua kecuali A-Z a-z 0-9 - _ . ~ (garis miring dipertahankan untuk path). */
export const awsEncode = (s: string, keepSlash = false) => {
  const out = encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return keepSlash ? out.replace(/%2F/g, '/') : out;
};

export interface SignInput {
  method: string;
  host: string;
  /** Path yang SUDAH dikodekan (mis. /bucket/media/a.webp). */
  path: string;
  /** Header tambahan yang ikut ditandatangani (selain host dan x-amz-date). */
  headers?: Record<string, string>;
  payloadHash: string;
  /** Format AWS: YYYYMMDDTHHMMSSZ. */
  amzDate: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export function signV4(input: SignInput): {
  authorization: string;
  headers: Record<string, string>;
} {
  const all: Record<string, string> = { host: input.host, 'x-amz-date': input.amzDate };
  for (const [k, v] of Object.entries(input.headers ?? {})) all[k.toLowerCase()] = v;
  const names = Object.keys(all).sort();
  const canonicalHeaders = names
    .map((n) => `${n}:${all[n]!.trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    input.method,
    input.path,
    '',
    canonicalHeaders,
    signedHeaders,
    input.payloadHash,
  ].join('\n');
  const day = input.amzDate.slice(0, 8);
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, sha256Hex(canonicalRequest)].join(
    '\n',
  );
  const kDate = hmac(`AWS4${input.secretAccessKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, input.region), input.service), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    headers: all,
  };
}

export interface S3Config {
  /** Mis. https://<account_id>.r2.cloudflarestorage.com */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
}

const amzDateOf = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

/** Penyimpanan S3/R2 (path-style). Tanpa dependensi: `fetch` + SigV4. */
export function s3Storage(
  config: S3Config,
  fetchImpl: typeof fetch = fetch,
  now: () => Date = () => new Date(),
): ObjectStorage {
  const base = new URL(config.endpoint);
  const region = config.region ?? 'auto';
  const request = async (
    method: 'PUT' | 'GET' | 'DELETE',
    key: string,
    body?: Buffer,
    mime?: string,
  ) => {
    if (!key || key.startsWith('/') || key.split('/').some((p) => p === '..' || p === '.')) {
      throw new Error('Kunci penyimpanan tidak valid');
    }
    const objectPath = `/${awsEncode(config.bucket)}/${awsEncode(key, true)}`;
    const payloadHash = sha256Hex(body ?? '');
    const extra: Record<string, string> = { 'x-amz-content-sha256': payloadHash };
    if (mime) extra['content-type'] = mime;
    const signed = signV4({
      method,
      host: base.host,
      path: objectPath,
      headers: extra,
      payloadHash,
      amzDate: amzDateOf(now()),
      region,
      service: 's3',
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    });
    // Host diisi fetch dari URL; header lain dikirim apa adanya.
    const headers = Object.fromEntries(
      Object.entries(signed.headers).filter(([name]) => name !== 'host'),
    );
    let res: Response;
    try {
      res = await fetchImpl(`${base.origin}${objectPath}`, {
        method,
        headers: { ...headers, authorization: signed.authorization },
        body: body ? new Uint8Array(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new StorageError('Koneksi ke penyimpanan gagal');
    }
    return res;
  };
  return {
    async put(key, data, mime) {
      const res = await request('PUT', key, data, mime);
      if (!res.ok) throw new StorageError(`Penyimpanan menolak unggahan (${res.status})`);
    },
    async get(key) {
      const res = await request('GET', key);
      if (res.status === 404) throw new StorageNotFoundError();
      if (!res.ok) throw new StorageError(`Penyimpanan menolak pembacaan (${res.status})`);
      return Buffer.from(await res.arrayBuffer());
    },
    async delete(key) {
      const res = await request('DELETE', key);
      if (!res.ok && res.status !== 404) {
        throw new StorageError(`Penyimpanan menolak penghapusan (${res.status})`);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Pemilihan dari lingkungan.

type Env = Record<string, string | undefined>;

function r2Config(env: Env, bucketVar: 'R2_BUCKET_PRIVATE' | 'R2_BUCKET_MEDIA'): S3Config {
  const need = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', bucketVar] as const;
  const missing = need.filter((k) => !env[k]?.trim());
  if (missing.length > 0) {
    throw new StorageError(`STORAGE_DRIVER=r2 butuh ${missing.join(', ')}`);
  }
  return {
    endpoint: `https://${env.R2_ACCOUNT_ID!.trim()}.r2.cloudflarestorage.com`,
    bucket: env[bucketVar]!.trim(),
    accessKeyId: env.R2_ACCESS_KEY_ID!.trim(),
    secretAccessKey: env.R2_SECRET_ACCESS_KEY!.trim(),
  };
}

export function storageDriver(env: Env = process.env): 'local' | 'r2' {
  const d = env.STORAGE_DRIVER?.trim().toLowerCase();
  if (!d || d === 'local') return 'local';
  if (d === 'r2') return 'r2';
  throw new StorageError('STORAGE_DRIVER harus local atau r2');
}

/** Wadah privat (bukti bayar). */
export function privateStorage(env: Env = process.env): ObjectStorage {
  return storageDriver(env) === 'r2'
    ? s3Storage(r2Config(env, 'R2_BUCKET_PRIVATE'))
    : localStorage(env.UPLOAD_DIR ?? './uploads');
}

/** Wadah media publik (Pustaka Media). */
export function mediaStorage(env: Env = process.env): ObjectStorage {
  if (storageDriver(env) === 'r2') return s3Storage(r2Config(env, 'R2_BUCKET_MEDIA'));
  return localStorage(env.MEDIA_DIR ?? path.join(env.UPLOAD_DIR ?? './uploads', 'public'));
}
