import { describe, expect, it } from 'vitest';
import { legalDocuments } from '../../src/content/legal';
import { legalToText, parseLegal } from '../../src/features/legal/body';
import { legalDate, legalTypeOfSlug, versionLabel } from '../../src/features/legal';

const versioned = legalDocuments.filter((d) => legalTypeOfSlug(d.slug));

describe('teks bertanda dokumen legal', () => {
  it('tiga dokumen berversi', () => {
    expect(versioned.map((d) => d.slug).sort()).toEqual([
      'kebijakan-privasi',
      'pembatalan-refund',
      'syarat-ketentuan',
    ]);
  });

  it.each(versioned.map((d) => [d.slug, d] as const))(
    '%s: teks bawaan bolak-balik tanpa kehilangan isi',
    (_slug, d) => {
      const body = { summary: d.summary?.items ?? [], intro: d.intro ?? '', sections: d.sections };
      const parsed = parseLegal(legalToText(body));
      expect(parsed.errors).toEqual([]);
      expect({ summary: parsed.summary, intro: parsed.intro, sections: parsed.sections }).toEqual(
        body,
      );
    },
  );

  it('mengurai semua jenis blok', () => {
    const p = parseLegal(
      [
        '* Satu',
        '* Dua',
        'Pembuka dokumen',
        'yang disambung.',
        '',
        '# Judul *pasal* | Pendek',
        '1.1 Butir pertama',
        'masih butir pertama.',
        '1.2 Butir kedua',
        '',
        '[Confirmed|ok] Sudah bayar',
        '[Pending Payment|pending] Belum bayar',
        '',
        '- Kunci: Nilai',
        '- Lain: Nilai lain',
        '',
        'Tabel: Contoh',
        '| Waktu | #Persen |',
        '|---|---|',
        '| H-30 // sebelum berangkat | 100% |',
        '',
        '1) Siapkan | Kode booking',
        '2) Kirim | Lewat email',
        '',
        'Catatan: Kecil saja.',
        '',
        '# Kedua {#pasal-dua}',
        '2.1 Isi',
      ].join('\n'),
    );
    expect(p.errors).toEqual([]);
    expect(p.summary).toEqual(['Satu', 'Dua']);
    expect(p.intro).toBe('Pembuka dokumen yang disambung.');
    expect(p.sections.map((s) => [s.id, s.tocTitle])).toEqual([
      ['pendek', 'Pendek'],
      ['pasal-dua', undefined],
    ]);
    expect(p.sections[0]!.blocks).toEqual([
      { type: 'clause', no: '1.1', text: 'Butir pertama masih butir pertama.' },
      { type: 'clause', no: '1.2', text: 'Butir kedua' },
      {
        type: 'statuses',
        items: [
          { badge: 'Confirmed', tone: 'ok', text: 'Sudah bayar' },
          { badge: 'Pending Payment', tone: 'pending', text: 'Belum bayar' },
        ],
      },
      {
        type: 'rows',
        items: [
          { k: 'Kunci', v: 'Nilai' },
          { k: 'Lain', v: 'Nilai lain' },
        ],
      },
      {
        type: 'table',
        caption: 'Contoh',
        head: ['Waktu', 'Persen'],
        rows: [['H-30\nsebelum berangkat', '100%']],
        numeric: [1],
      },
      {
        type: 'steps',
        items: [
          { title: 'Siapkan', text: 'Kode booking' },
          { title: 'Kirim', text: 'Lewat email' },
        ],
      },
      { type: 'note', text: 'Kecil saja.' },
    ]);
  });

  it('galat dengan nomor baris', () => {
    expect(parseLegal('').errors).toContain(
      'Dokumen belum punya pasal. Awali pasal dengan "# Judul".',
    );
    const p = parseLegal(
      [
        '# Satu {#sama}',
        'teks lepas tanpa penanda',
        '[X|merah] nada salah',
        '| a | b |',
        '| 1 |',
        '# Dua {#sama}',
        '# Tiga {#Huruf_Besar}',
        '3.1 ok',
      ].join('\n'),
    );
    expect(p.errors.join('\n')).toMatch(/Baris 2: baris tidak dikenali/);
    expect(p.errors.join('\n')).toMatch(/Baris 3: nada lencana "merah"/);
    expect(p.errors.join('\n')).toMatch(/Baris 4: setiap baris tabel harus punya 2 kolom/);
    expect(p.errors.join('\n')).toMatch(/Baris 6: jangkar "sama" sudah dipakai/);
    expect(p.errors.join('\n')).toMatch(/Baris 7: jangkar "Huruf_Besar"/);
    expect(p.errors.join('\n')).toMatch(/Pasal "Dua" masih kosong/);
  });

  it('"Tabel:" harus tepat sebelum tabel; isi terlalu panjang ditolak', () => {
    expect(parseLegal('# A\nTabel: x\n1.1 b').errors.join()).toMatch(/Baris 3: "Tabel:"/);
    expect(parseLegal('# A\n1.1 ' + 'x'.repeat(130_000)).errors[0]).toMatch(/terlalu panjang/);
  });

  it('jangkar dibuat dari label daftar isi atau judul', () => {
    const p = parseLegal('# Hak *pemilik data*\n1.1 a\n\n# Ölçü & Biaya | Biaya Lain\n2.1 b');
    expect(p.sections.map((s) => s.id)).toEqual(['hak-pemilik-data', 'biaya-lain']);
  });
});

describe('label versi dan tanggal', () => {
  it('versi N.0 dan tanggal WIB gaya dokumen', () => {
    expect(versionLabel(3)).toBe('3.0');
    expect(legalDate(new Date('2026-11-30T17:00:00Z'))).toBe('1 Des 2026');
    expect(legalDate(new Date('2027-01-05T03:00:00Z'))).toBe('5 Jan 2027');
  });
});
