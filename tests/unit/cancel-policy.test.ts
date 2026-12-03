import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIERS,
  allocateRefund,
  daysBetween,
  parseTiers,
  refundAmountFor,
  refundPercentFor,
  tierText,
} from '../../src/features/booking';

describe('refundPercentFor', () => {
  const tiers = [
    { fromDays: 30, toDays: null, refundPercent: 90 },
    { fromDays: 14, toDays: 29, refundPercent: 50 },
    { fromDays: 0, toDays: 13, refundPercent: 10 },
  ];
  it('memilih tingkat yang cocok di setiap batas', () => {
    expect(refundPercentFor(tiers, 100)).toBe(90);
    expect(refundPercentFor(tiers, 30)).toBe(90);
    expect(refundPercentFor(tiers, 29)).toBe(50);
    expect(refundPercentFor(tiers, 14)).toBe(50);
    expect(refundPercentFor(tiers, 13)).toBe(10);
    expect(refundPercentFor(tiers, 0)).toBe(10);
  });
  it('sudah berangkat atau tanpa tingkat yang cocok: 0%', () => {
    expect(refundPercentFor(tiers, -1)).toBe(0);
    expect(refundPercentFor([], 10)).toBe(0);
    expect(refundPercentFor([{ fromDays: 20, toDays: null, refundPercent: 80 }], 5)).toBe(0);
  });
  it('tingkat yang tumpang tindih: yang paling spesifik menang', () => {
    const t = [
      { fromDays: 0, toDays: null, refundPercent: 20 },
      { fromDays: 10, toDays: null, refundPercent: 60 },
    ];
    expect(refundPercentFor(t, 12)).toBe(60);
    expect(refundPercentFor(t, 9)).toBe(20);
  });
  it('angka bawaan: makin dekat makin kecil, tidak pernah di atas 100', () => {
    const p = [60, 20, 10, 3, 0].map((d) => refundPercentFor(DEFAULT_TIERS, d));
    expect(p).toEqual([100, 50, 25, 0, 0]);
    expect(refundPercentFor([{ fromDays: 0, toDays: null, refundPercent: 250 }], 1)).toBe(100);
  });
});

describe('refundAmountFor', () => {
  it('dibulatkan ke bawah dan selalu bilangan bulat', () => {
    expect(refundAmountFor(1_000_001, 50)).toBe(500_000);
    expect(refundAmountFor(2_000_000, 90)).toBe(1_800_000);
    expect(refundAmountFor(0, 90)).toBe(0);
    expect(refundAmountFor(-5, 50)).toBe(0);
    expect(refundAmountFor(999, 100)).toBe(999);
  });
});

describe('daysBetween dan parseTiers', () => {
  it('selisih hari kalender, negatif bila sudah lewat', () => {
    expect(daysBetween('2027-01-01', '2027-01-31')).toBe(30);
    expect(daysBetween('2027-01-31', '2027-01-01')).toBe(-30);
    expect(daysBetween('2027-03-01', '2027-03-01')).toBe(0);
  });
  it('bentuk rusak dibuang, bukan dipercaya', () => {
    expect(parseTiers(null)).toEqual([]);
    expect(parseTiers('x')).toEqual([]);
    expect(
      parseTiers([
        { fromDays: 5, toDays: null, refundPercent: 40 },
        { fromDays: -1, toDays: null, refundPercent: 40 },
        { fromDays: 1.5, toDays: null, refundPercent: 40 },
        { fromDays: 2, toDays: 'x', refundPercent: 40 },
        { fromDays: 2, toDays: 3, refundPercent: 'x' },
        null,
        { fromDays: 0, toDays: 4, refundPercent: 999 },
      ]),
    ).toEqual([
      { fromDays: 5, toDays: null, refundPercent: 40 },
      { fromDays: 0, toDays: 4, refundPercent: 100 },
    ]);
  });
  it('teks tingkat mudah dibaca', () => {
    expect(tierText({ fromDays: 30, toDays: null, refundPercent: 90 })).toBe(
      '30 hari atau lebih sebelum berangkat: 90%',
    );
    expect(tierText({ fromDays: 14, toDays: 29, refundPercent: 50 })).toBe(
      '14 sampai 29 hari sebelum berangkat: 50%',
    );
  });
});

describe('allocateRefund', () => {
  const rows = [
    { id: 'balance', room: 1_400_000 },
    { id: 'dp', room: 600_000 },
  ];
  it('pembayaran terbaru dulu, tanpa melampaui sisa tiap pembayaran', () => {
    expect(allocateRefund(rows, 1_700_000)).toEqual([
      { paymentId: 'balance', amount: 1_400_000 },
      { paymentId: 'dp', amount: 300_000 },
    ]);
    expect(allocateRefund(rows, 500_000)).toEqual([{ paymentId: 'balance', amount: 500_000 }]);
  });
  it('melebihi total: null; nol: tanpa baris', () => {
    expect(allocateRefund(rows, 2_000_001)).toBeNull();
    expect(allocateRefund(rows, 0)).toEqual([]);
  });
});
