import { describe, expect, it } from 'vitest';
import { bodyToText, parseBody, readMinutesOf } from '../../src/features/journal/body';
import {
  badLinks,
  escapeRich,
  parseRich,
  safeHref,
  stripRich,
} from '../../src/features/journal/inline';

describe('penanda di dalam teks post', () => {
  it('mengurai tebal, miring, garis bawah, dan tautan', () => {
    expect(parseRich('a **b** *c* __d__ [e](https://x.id)')).toEqual([
      { t: 'text', v: 'a ' },
      { t: 'b', c: [{ t: 'text', v: 'b' }] },
      { t: 'text', v: ' ' },
      { t: 'i', c: [{ t: 'text', v: 'c' }] },
      { t: 'text', v: ' ' },
      { t: 'u', c: [{ t: 'text', v: 'd' }] },
      { t: 'text', v: ' ' },
      { t: 'a', href: 'https://x.id', c: [{ t: 'text', v: 'e' }] },
    ]);
  });

  it('mendukung penanda bersarang', () => {
    expect(parseRich('**tebal dan *miring***')).toEqual([
      {
        t: 'b',
        c: [
          { t: 'text', v: 'tebal dan ' },
          { t: 'i', c: [{ t: 'text', v: 'miring' }] },
        ],
      },
    ]);
    expect(stripRich('**a *b* c** [d __e__](/trips)')).toBe('a b c d e');
  });

  it('membiarkan penanda yang tidak berpasangan atau berspasi sebagai teks', () => {
    expect(stripRich('2 * 3 * 4')).toBe('2 * 3 * 4');
    expect(stripRich('**tanpa penutup')).toBe('**tanpa penutup');
    expect(stripRich('snake_case_name dan a_b')).toBe('snake_case_name dan a_b');
  });

  it('menulis tanda apa adanya dengan escape, dan escapeRich membalikkannya', () => {
    expect(stripRich('\\*bukan miring\\*')).toBe('*bukan miring*');
    for (const raw of ['5 * 6 * 7', 'a__b__c', '[x](y)', 'path\\ke', 'biasa saja']) {
      expect(stripRich(escapeRich(raw))).toBe(raw);
    }
  });

  it('hanya menerima alamat tautan yang aman', () => {
    expect(safeHref('https://a.id/x')).toBe('https://a.id/x');
    expect(safeHref('/trips')).toBe('/trips');
    expect(safeHref('mailto:a@b.id')).toBe('mailto:a@b.id');
    expect(safeHref('tel:+62811')).toBe('tel:+62811');
    for (const bad of ['javascript:alert(1)', '//evil.id', 'data:text/html,x', 'ftp://x', '']) {
      expect(safeHref(bad)).toBeNull();
    }
    const found = badLinks('[x](javascript:alert) dan [y](https://ok.id)');
    expect(found).toEqual(['javascript:alert']);
    // Tautan tak aman tidak pernah menjadi simpul tautan.
    expect(JSON.stringify(parseRich('[x](javascript:alert(1))'))).not.toContain('"a"');
  });
});

describe('isi post: daftar dan tautan', () => {
  it('mengurai daftar dan mengembalikannya ke teks yang sama', () => {
    const text = 'Pembuka.\n\n- Jaket **tebal**\n- Masker\n- [Tiket](/trips)\n\nPenutup.';
    const { blocks, errors } = parseBody(text);
    expect(errors).toEqual([]);
    expect(blocks[1]).toEqual({
      type: 'list',
      items: ['Jaket **tebal**', 'Masker', '[Tiket](/trips)'],
    });
    expect(bodyToText(blocks)).toBe(text);
  });

  it('menolak tautan berbahaya dan butir kosong', () => {
    const bad = parseBody('Lihat [ini](javascript:alert(1)).');
    expect(bad.errors.join(' ')).toContain('tidak diterima');
    expect(parseBody('- satu\n- ').errors.join(' ')).toContain('kosong');
  });

  it('menghitung waktu baca tanpa penanda', () => {
    const words = Array.from({ length: 400 }, () => '**kata**').join(' ');
    const { blocks } = parseBody(words);
    expect(readMinutesOf(blocks)).toBe(2);
  });
});

describe('penanda bertumpuk dan alamat yang menipu', () => {
  it('membaca miring yang diawali tebal, dan tetap membaca tebal yang diawali miring', () => {
    expect(parseRich('***a** b*')).toEqual([
      {
        t: 'i',
        c: [
          { t: 'b', c: [{ t: 'text', v: 'a' }] },
          { t: 'text', v: ' b' },
        ],
      },
    ]);
    expect(parseRich('***a* b**')).toEqual([
      {
        t: 'b',
        c: [
          { t: 'i', c: [{ t: 'text', v: 'a' }] },
          { t: 'text', v: ' b' },
        ],
      },
    ]);
    expect(stripRich('***a***')).toBe('a');
  });

  it('menolak alamat "/\\" yang dibaca browser sebagai domain lain', () => {
    expect(safeHref('/\\evil.example')).toBeNull();
    expect(safeHref('/trips')).toBe('/trips');
  });
});
