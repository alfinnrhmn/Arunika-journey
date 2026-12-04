import { describe, expect, it } from 'vitest';
import {
  ContactError,
  MESSAGE_MAX,
  parseContactInput,
  parseInboxTab,
} from '../../src/features/contact';
import { can } from '../../src/server/auth/permissions';

const valid = {
  topik: 'Open Trip',
  nama: '  Sinta Rahma ',
  email: ' Sinta@Contoh.ID ',
  whatsapp: '',
  kode: '',
  pesan: 'Apakah jadwal Bromo bulan depan masih ada kursi?',
};

const issuesOf = (raw: Record<string, unknown>) => {
  try {
    parseContactInput(raw);
  } catch (e) {
    expect(e).toBeInstanceOf(ContactError);
    return (e as ContactError).issues;
  }
  throw new Error('seharusnya gagal');
};

describe('parseContactInput', () => {
  it('merapikan isian yang valid', () => {
    const input = parseContactInput(valid);
    expect(input).toMatchObject({
      topik: 'Open Trip',
      nama: 'Sinta Rahma',
      email: 'sinta@contoh.id',
      whatsapp: '',
      kode: '',
    });
  });

  it('menormalkan WhatsApp dan kode booking', () => {
    const input = parseContactInput({
      ...valid,
      whatsapp: '+62 812-3456-7890',
      kode: ' arj-2611-0187 ',
    });
    expect(input.whatsapp).toBe('081234567890');
    expect(input.kode).toBe('ARJ-2611-0187');
    expect(parseContactInput({ ...valid, kode: 'rq-2611-0012' }).kode).toBe('RQ-2611-0012');
  });

  it('menolak topik di luar daftar, email salah, kode salah, dan pesan terlalu pendek atau panjang', () => {
    const issues = issuesOf({
      topik: 'Pinjaman',
      nama: 'A',
      email: 'bukan-email',
      whatsapp: '12',
      kode: 'XYZ-1',
      pesan: 'halo',
    });
    expect(Object.keys(issues).sort()).toEqual(
      ['email', 'kode', 'nama', 'pesan', 'topik', 'whatsapp'].sort(),
    );
    expect(issuesOf({ ...valid, pesan: 'x'.repeat(MESSAGE_MAX + 1) }).pesan).toMatch(
      /terlalu panjang/,
    );
  });

  it('bidang wajib yang hilang menghasilkan pesan per bidang', () => {
    const issues = issuesOf({});
    expect(issues).toHaveProperty('topik');
    expect(issues).toHaveProperty('nama');
    expect(issues).toHaveProperty('email');
    expect(issues).toHaveProperty('pesan');
  });
});

describe('kotak masuk', () => {
  it('tab yang tidak dikenal kembali ke "baru"', () => {
    expect(parseInboxTab('dibalas')).toBe('dibalas');
    expect(parseInboxTab('<script>')).toBe('baru');
    expect(parseInboxTab(null)).toBe('baru');
  });

  it('kedua peran mengelola pesan, hanya Owner yang menghapus', () => {
    expect(can('admin_ops', 'pesan.kelola')).toBe(true);
    expect(can('owner', 'pesan.kelola')).toBe(true);
    expect(can('admin_ops', 'pesan.hapus')).toBe(false);
    expect(can('owner', 'pesan.hapus')).toBe(true);
  });
});
