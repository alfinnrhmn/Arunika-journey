import { describe, expect, it } from 'vitest';
import { FAQ_MAX_ITEMS, faqToText, parseFaqText } from '../../src/features/pages/faq';

const CATS = ['umum', 'open'] as const;

describe('parseFaqText', () => {
  it('tanpa kategori: pertanyaan dan jawaban multi-baris digabung', () => {
    const r = parseFaqText(
      '## Apa itu Arunika?\nBiro perjalanan\nberbasis di Sleman.\n\n## Apakah aman?\nTentu, ada asuransi.',
    );
    expect(r.errors).toEqual([]);
    expect(r.items).toEqual([
      { q: 'Apa itu Arunika?', a: 'Biro perjalanan berbasis di Sleman.' },
      { q: 'Apakah aman?', a: 'Tentu, ada asuransi.' },
    ]);
  });

  it('dengan kategori: huruf besar diterima, kategori asing ditolak, kategori hilang ditolak', () => {
    const ok = parseFaqText('## Open | Bagaimana cara pesan?\nPilih jadwal lalu bayar DP.', CATS);
    expect(ok.items[0]).toMatchObject({ category: 'open', q: 'Bagaimana cara pesan?' });
    const bad = parseFaqText(
      '## lain | Pertanyaan apa saja?\nJawaban cukup panjang.\n## Tanpa kategori saja?\nJawaban cukup panjang.',
      CATS,
    );
    expect(bad.errors.map((e) => e.line)).toEqual([1, 3]);
    expect(bad.errors[0]!.message).toContain('tidak dikenal');
  });

  it('galat memuat nomor baris: jawaban pendek, tanpa jawaban, teks tanpa pertanyaan, kosong', () => {
    expect(parseFaqText('## Pertanyaan sah?\nsingkat').errors).toEqual([
      { line: 1, message: expect.stringContaining('Jawaban minimal') },
    ]);
    expect(parseFaqText('## Pertanyaan sah?').errors[0]!.line).toBe(1);
    expect(
      parseFaqText('jawaban yatim\n## Pertanyaan sah?\nJawaban cukup panjang.').errors[0],
    ).toMatchObject({
      line: 1,
    });
    expect(parseFaqText('   \n\n').errors[0]!.message).toContain('minimal satu');
    expect(parseFaqText('## ab\nJawaban cukup panjang.').errors[0]!.message).toContain(
      'Pertanyaan minimal',
    );
  });

  it('batas jumlah, panjang jawaban, dan panjang teks', () => {
    const many = Array.from(
      { length: FAQ_MAX_ITEMS + 1 },
      (_, i) => `## Pertanyaan nomor ${i}?\nJawaban yang cukup.`,
    ).join('\n');
    expect(parseFaqText(many).errors[0]!.message).toContain('Maksimal');
    expect(parseFaqText(`## Pertanyaan sah?\n${'a'.repeat(1501)}`).errors[0]!.message).toContain(
      'maksimal',
    );
    expect(parseFaqText('x'.repeat(60_001)).errors[0]!.message).toContain('terlalu panjang');
  });

  it('CRLF diterima dan faqToText bolak-balik stabil', () => {
    const src = '## umum | Apakah perlu akun?\r\nTidak perlu akun untuk memesan.\r\n';
    const r = parseFaqText(src, CATS);
    expect(r.errors).toEqual([]);
    const text = faqToText(r.items, true);
    expect(parseFaqText(text, CATS).items).toEqual(r.items);
  });
});
