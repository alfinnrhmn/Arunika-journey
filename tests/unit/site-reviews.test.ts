import { describe, expect, it } from 'vitest';
import { ratingText, reviewByline, VERIFIED_NOTE } from '../../src/features/reviews/site';
import type { PublicReview } from '../../src/features/reviews';

const review = (over: Partial<PublicReview> = {}): PublicReview => ({
  id: 'r1',
  authorName: 'Nadia K.',
  body: 'Perjalanan yang rapi dan jelas.',
  rating: 5,
  tripId: 't1',
  tripTitle: 'Bromo Sunrise Experience',
  tripSlug: 'bromo-sunrise-experience',
  month: 'Agustus 2026',
  ...over,
});

describe('teks ulasan situs', () => {
  it('nama, trip, dan bulan; bulan kosong dilewati', () => {
    expect(reviewByline(review())).toBe('Nadia K., Bromo Sunrise Experience · Agustus 2026');
    expect(reviewByline(review({ month: '' }))).toBe('Nadia K., Bromo Sunrise Experience');
  });

  it('rating memakai koma desimal dan jumlah ulasan', () => {
    expect(ratingText({ average: 4.8, count: 12 })).toBe('4,8 / 5 dari 12 ulasan');
    expect(ratingText({ average: 5, count: 1 })).toBe('5 / 5 dari 1 ulasan');
  });

  it('catatan ulasan sungguhan tidak menyebut "contoh"', () => {
    expect(VERIFIED_NOTE.toLowerCase()).not.toContain('contoh');
  });
});
