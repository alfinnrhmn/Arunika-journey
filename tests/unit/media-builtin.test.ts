import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uploadBuiltinPhotos } from '../../src/features/media/builtin';
import { siteMediaReader } from '../../src/features/media/source';
import { StorageNotFoundError, type ObjectStorage } from '../../src/server/storage';

// Folder uji di dalam proyek (node_modules/.cache, diabaikan Git), bukan folder sementara sistem.
const dir = path.resolve('node_modules/.cache', `uji-foto-${randomUUID()}`);

const png = (w: number, h: number) => {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
};

const memory = () => {
  const files = new Map<string, { data: Buffer; mime: string }>();
  const storage: ObjectStorage = {
    async put(key, data, mime) {
      files.set(key, { data, mime });
    },
    async get(key) {
      const f = files.get(key);
      if (!f) throw new StorageNotFoundError();
      return f.data;
    },
    async delete(key) {
      files.delete(key);
    },
  };
  return { storage, files };
};

beforeAll(async () => {
  await mkdir(path.join(dir, 'sub'), { recursive: true });
  await writeFile(path.join(dir, 'kawah-ijen.png'), png(40, 30));
  await writeFile(path.join(dir, 'Logo (2).png'), png(10, 10));
  await writeFile(path.join(dir, 'palsu.webp'), png(10, 10)); // isi PNG berekstensi webp
  await writeFile(path.join(dir, 'catatan.txt'), 'bukan gambar');
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('uploadBuiltinPhotos', () => {
  it('mengunggah gambar sah sebagai foto/<nama>, melewati yang tidak sah dan subfolder', async () => {
    const { storage, files } = memory();
    const r = await uploadBuiltinPhotos(storage, dir);
    expect(r.uploaded).toEqual(['kawah-ijen.png']);
    expect(r.invalid.sort()).toEqual(['Logo (2).png', 'catatan.txt', 'palsu.webp']);
    expect([...files.keys()]).toEqual(['foto/kawah-ijen.png']);
    expect(files.get('foto/kawah-ijen.png')!.mime).toBe('image/png');
  });

  it('aman diulang: yang sudah ada dilewati, kecuali diminta ganti', async () => {
    const { storage, files } = memory();
    await storage.put('foto/kawah-ijen.png', Buffer.from('lama'), 'image/png');
    const again = await uploadBuiltinPhotos(storage, dir);
    expect(again).toMatchObject({ uploaded: [], existing: ['kawah-ijen.png'] });
    expect(files.get('foto/kawah-ijen.png')!.data.toString()).toBe('lama');
    const replaced = await uploadBuiltinPhotos(storage, dir, { replace: true });
    expect(replaced.uploaded).toEqual(['kawah-ijen.png']);
    expect(files.get('foto/kawah-ijen.png')!.data.equals(png(40, 30))).toBe(true);
  });
});

describe('siteMediaReader untuk foto bawaan', () => {
  it('membaca dari wadah media bila berkas tidak ada di folder public', async () => {
    const { storage } = memory();
    await storage.put('foto/hanya-di-wadah.webp', Buffer.from('isi'), 'image/webp');
    const read = siteMediaReader(storage);
    expect((await read('foto/hanya-di-wadah.webp'))?.toString()).toBe('isi');
    expect(await read('foto/tidak-ada.webp')).toBeNull();
    expect(await read('foto/../package.json')).toBeNull();
  });
});
