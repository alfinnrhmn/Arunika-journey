import { describe, expect, it } from 'vitest';
import { monthLabel, quoteSize, suggestedName, BODY_MAX } from '../../src/features/reviews';
import { readReviewToken, reviewPath, reviewToken } from '../../src/features/reviews/token';
import { unsubscribeToken } from '../../src/features/waitlist/unsubscribe';

const SECRET = 'rahasia-uji-yang-cukup-panjang-0123456789';
const ID = '01968f2c-1234-7abc-8def-0123456789ab';

describe('ulasan: bantuan murni', () => {
  it('usulan nama tampil', () => {
    expect(suggestedName('Nadia Kartika Putri')).toBe('Nadia P.');
    expect(suggestedName('  budi  ')).toBe('budi');
    expect(suggestedName('Ani susanti')).toBe('Ani S.');
    expect(suggestedName('')).toBe('');
  });

  it('label bulan dan tingkat ukuran kutipan', () => {
    expect(monthLabel('2026-08-14')).toBe('Agustus 2026');
    expect(monthLabel(null)).toBe('');
    expect(quoteSize('a'.repeat(180))).toBe('s');
    expect(quoteSize('a'.repeat(181))).toBe('m');
    expect(quoteSize('a'.repeat(600))).toBe('l');
    expect(quoteSize('a'.repeat(BODY_MAX))).toBe('xl');
  });

  it('token ulasan bertanda tangan dan terpisah dari token berhenti waitlist', () => {
    const t = reviewToken(ID, SECRET);
    expect(readReviewToken(t, SECRET)).toBe(ID);
    expect(readReviewToken(t, `${SECRET}-lain`)).toBeNull();
    expect(readReviewToken(`${ID}.${t.split('.')[1]!.slice(1)}x`, SECRET)).toBeNull();
    expect(readReviewToken(unsubscribeToken(ID, SECRET), SECRET)).toBeNull();
    expect(readReviewToken('x'.repeat(300), SECRET)).toBeNull();
    expect(reviewPath('a.b+c')).toBe('/ulasan?t=a.b%2Bc');
  });
});
