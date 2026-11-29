import { describe, expect, it } from 'vitest';
import {
  confirmationRows,
  isQuoteError,
  isRequestCode,
  jakartaToday,
  normalizeNationalPhone,
  parseRequestInput,
  readConfirmCookie,
  requestSchema,
  type RequestInput,
} from '../../src/features/quotes';

// 28 Nov 2026 12:00 UTC = 28 Nov 2026 19:00 WIB.
const NOW = new Date('2026-11-28T12:00:00Z');

const valid = {
  tujuan: ['Bromo', 'Yogyakarta'],
  tanggal: '2027-01-09',
  fleksibel: true,
  durasi: '4',
  dewasa: 2,
  anak: 2,
  anggaran: 'belum-tahu',
  cerita: 'Liburan keluarga, anak masih kecil.',
  nama: '  Nadia Putri ',
  email: 'Nadia@Example.com ',
  email2: 'nadia@example.com',
  telepon: '812 3456 7890',
  sumber: 'journal',
};

/** Pesan galat per bidang untuk input yang diubah sebagian dari `valid`. */
function issuesFor(over: Record<string, unknown>) {
  try {
    parseRequestInput({ ...valid, ...over }, NOW);
  } catch (e) {
    if (isQuoteError(e)) return e.detail.issues as Record<string, string>;
    throw e;
  }
  return null;
}

describe('jakartaToday', () => {
  it('memakai tanggal Jakarta, bukan UTC', () => {
    expect(jakartaToday(new Date('2026-11-28T18:00:00Z'))).toBe('2026-11-29');
    expect(jakartaToday(new Date('2026-11-28T16:59:00Z'))).toBe('2026-11-28');
  });
});

describe('normalizeNationalPhone', () => {
  it.each([
    ['812 3456 7890', '081234567890'],
    ['0812-3456-7890', '081234567890'],
    ['+62 812 3456 7890', '081234567890'],
    ['62812345678', '0812345678'],
    ['', ''],
    ['   ', ''],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeNationalPhone(input)).toBe(expected);
  });

  it.each(['1234567', '12345678901234', '08'])('menolak %s', (input) => {
    expect(normalizeNationalPhone(input)).toBe('invalid');
  });
});

describe('requestSchema', () => {
  it('menormalkan isian yang sah', () => {
    const r = parseRequestInput(valid, NOW);
    expect(r.nama).toBe('Nadia Putri');
    expect(r.email).toBe('nadia@example.com');
    expect(r.telepon).toBe('081234567890');
    expect(r.dewasa + r.anak).toBe(4);
    expect(r.tujuan).toEqual(['Bromo', 'Yogyakarta']);
  });

  it('menerima isian minimum (tanpa tujuan, anggaran, cerita, telepon, sumber)', () => {
    const r = parseRequestInput(
      {
        tanggal: '2026-11-29',
        durasi: '1',
        dewasa: 1,
        anak: 0,
        nama: 'Ab',
        email: 'a@b.co',
        email2: 'a@b.co',
      },
      NOW,
    );
    expect(r.tujuan).toEqual([]);
    expect(r.telepon).toBe('');
    expect(r.anggaran).toBe('');
    expect(r.sumber).toBe('');
    expect(r.fleksibel).toBe(false);
  });

  it('tanggal: hari ini (WIB) boleh, kemarin tidak', () => {
    expect(issuesFor({ tanggal: '2026-11-28' })).toBeNull();
    expect(issuesFor({ tanggal: '2026-11-27' })?.tanggal).toMatch(/sudah lewat/);
  });

  it('tanggal: menolak yang tidak ada di kalender, format salah, dan terlalu jauh', () => {
    expect(issuesFor({ tanggal: '2027-02-30' })?.tanggal).toMatch(/belum valid/);
    expect(issuesFor({ tanggal: '09/01/2027' })?.tanggal).toMatch(/belum valid/);
    expect(issuesFor({ tanggal: '2029-11-28' })).toBeNull();
    expect(issuesFor({ tanggal: '2029-11-29' })?.tanggal).toMatch(/belum valid/);
    expect(issuesFor({ tanggal: '' })?.tanggal).toMatch(/Pilih perkiraan tanggal/);
  });

  it('durasi hanya dari opsi yang ada', () => {
    expect(issuesFor({ durasi: '9' })?.durasi).toBeTruthy();
    expect(issuesFor({ durasi: '' })?.durasi).toBeTruthy();
  });

  it('peserta: minimal 1 dewasa, batas 20, bilangan bulat; galat dilaporkan di bidang "peserta"', () => {
    expect(issuesFor({ dewasa: 0 })?.peserta).toMatch(/Minimal 1/);
    expect(issuesFor({ dewasa: 21 })?.peserta).toBeTruthy();
    expect(issuesFor({ anak: 21 })?.peserta).toBeTruthy();
    expect(issuesFor({ anak: -1 })?.peserta).toBeTruthy();
    expect(issuesFor({ dewasa: 1.5 })?.peserta).toBeTruthy();
    expect(issuesFor({ dewasa: '2' })?.peserta).toBeTruthy();
    expect(issuesFor({ dewasa: null })?.peserta).toBeTruthy();
  });

  it('cerita maksimal 1.500 karakter', () => {
    expect(issuesFor({ cerita: 'a'.repeat(1500) })).toBeNull();
    expect(issuesFor({ cerita: 'a'.repeat(1501) })?.cerita).toMatch(/terlalu panjang/);
  });

  it('nama dan email', () => {
    expect(issuesFor({ nama: '' })?.nama).toBe('Isi nama lengkap Anda.');
    expect(issuesFor({ nama: 'A' })?.nama).toMatch(/terlalu pendek/);
    expect(issuesFor({ email: 'bukan-email' })?.email).toMatch(/belum valid/);
    expect(issuesFor({ email: '' })?.email).toMatch(/Isi alamat email/);
    expect(issuesFor({ email2: 'lain@example.com' })?.email2).toMatch(/belum sama/);
  });

  it('telepon opsional, tetapi bila terisi harus 8 sampai 13 angka', () => {
    expect(issuesFor({ telepon: '' })).toBeNull();
    expect(issuesFor({ telepon: '123' })?.telepon).toBeTruthy();
    expect(issuesFor({ telepon: '1234567890123456' })?.telepon).toBeTruthy();
  });

  it('opsi anggaran dan sumber hanya dari daftar', () => {
    expect(issuesFor({ anggaran: 'sejuta-dolar' })?.anggaran).toBeTruthy();
    expect(issuesFor({ sumber: 'tidak-ada' })?.sumber).toBeTruthy();
    expect(issuesFor({ anggaran: '', sumber: '' })).toBeNull();
  });

  it('tujuan: maksimal 8 dan tiap nama maksimal 80 karakter', () => {
    expect(
      issuesFor({ tujuan: Array.from({ length: 9 }, (_, i) => `T${i}`) })?.tujuan,
    ).toBeTruthy();
    expect(issuesFor({ tujuan: ['x'.repeat(81)] })?.tujuan).toBeTruthy();
  });

  it('mengabaikan bidang asing (tidak ikut disimpan)', () => {
    const r = parseRequestInput({ ...valid, status: 'converted', code: 'RQ-0000-0000' }, NOW);
    expect(r).not.toHaveProperty('status');
    expect(r).not.toHaveProperty('code');
  });

  it('badan bukan objek ditolak sebagai invalid_input, bukan galat tak terduga', () => {
    for (const body of [null, 'teks', 42, []]) {
      expect(() => parseRequestInput(body, NOW)).toThrow();
      try {
        parseRequestInput(body, NOW);
      } catch (e) {
        expect(isQuoteError(e) && e.code === 'invalid_input').toBe(true);
      }
    }
  });

  it('requestSchema dapat dipakai langsung dengan jam yang ditentukan', () => {
    expect(requestSchema(NOW).safeParse(valid).success).toBe(true);
  });
});

describe('confirmationRows', () => {
  const input = parseRequestInput(valid, NOW) as RequestInput;

  it('menyusun ringkasan dari isian tervalidasi', () => {
    const rows = Object.fromEntries(confirmationRows(input));
    expect(rows.Tujuan).toBe('Bromo, Yogyakarta');
    expect(rows.Waktu).toBe('Januari 2027 (fleksibel)');
    expect(rows.Durasi).toBe('4 hari 3 malam');
    expect(rows.Peserta).toBe('2 dewasa, 2 anak');
    expect(rows.Nama).toBe('Nadia Putri');
    expect(rows.Email).toBe('nadia@example.com');
  });

  it('tanpa tujuan dan anggaran: tidak ada kosong yang membingungkan', () => {
    const rows = Object.fromEntries(
      confirmationRows({ ...input, tujuan: [], anggaran: '', fleksibel: false }),
    );
    expect(rows.Tujuan).toBe('Belum ditentukan');
    expect(rows.Anggaran).toBe('Dikosongkan');
    expect(rows.Waktu).toBe('9 Januari 2027');
  });
});

describe('cookie kilas konfirmasi', () => {
  const jar = (value?: string) =>
    ({ get: () => (value === undefined ? undefined : { value }) }) as unknown as Parameters<
      typeof readConfirmCookie
    >[0];
  const flash = {
    code: 'RQ-2611-0042',
    sentAt: '2026-11-28T12:00:00.000Z',
    rows: [['Tujuan', 'Bromo']],
  };

  it('membaca cookie yang sah', () => {
    expect(readConfirmCookie(jar(JSON.stringify(flash)))).toEqual(flash);
  });

  it.each([
    ['tanpa cookie', undefined],
    ['bukan JSON', '{rusak'],
    ['kode salah bentuk', JSON.stringify({ ...flash, code: 'ARJ-2611-0001' })],
    ['baris terlalu banyak', JSON.stringify({ ...flash, rows: Array(13).fill(['a', 'b']) })],
    ['nilai terlalu panjang', JSON.stringify({ ...flash, rows: [['a', 'x'.repeat(401)]] })],
  ])('menolak: %s', (_nama, value) => {
    expect(readConfirmCookie(jar(value))).toBeNull();
  });
});

describe('isRequestCode', () => {
  it('hanya RQ-YYMM-NNNN', () => {
    expect(isRequestCode('RQ-2611-0042')).toBe(true);
    expect(isRequestCode('rq-2611-0042')).toBe(false);
    expect(isRequestCode('ARJ-2611-0042')).toBe(false);
    expect(isRequestCode('RQ-2611-42')).toBe(false);
  });
});
