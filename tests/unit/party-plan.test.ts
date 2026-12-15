import { describe, expect, it } from 'vitest';
import {
  FEE_LABEL,
  planPartyChange,
  type PartyPlanInput,
} from '../../src/features/booking/party-plan';

/** Booking 3 dewasa x 1.000.000 + 1 anak x 600.000 = 3.600.000, DP 30% = 1.080.000. */
const base: PartyPlanInput = {
  status: 'confirmed',
  adults: 3,
  children: 1,
  priceLines: [
    { label: 'Dewasa', qty: 3, unitPrice: 1_000_000, amount: 3_000_000 },
    { label: 'Anak', qty: 1, unitPrice: 600_000, amount: 600_000 },
  ],
  dpPercent: 30,
  dpAmount: 1_080_000,
  paid: 1_080_000,
  childUnitNow: 750_000,
  refundPercent: 50,
};

describe('planPartyChange', () => {
  it('menambah peserta memakai harga beku; DP Confirmed tidak berubah; sisa bertambah', () => {
    const p = planPartyChange(base, { adults: 4, children: 1 });
    expect(p.seatDelta).toBe(1);
    expect(p.lines[0]).toEqual({
      label: 'Dewasa',
      qty: 4,
      unitPrice: 1_000_000,
      amount: 4_000_000,
    });
    expect(p.total).toBe(4_600_000);
    expect(p.dpAmount).toBe(1_080_000);
    expect(p.rest).toBe(3_520_000);
    expect(p.refund).toBe(0);
    expect(p.fee).toBe(0);
  });

  it('anak baru pada booking tanpa baris anak memakai harga anak paket saat ini', () => {
    const p = planPartyChange(
      { ...base, children: 0, priceLines: [base.priceLines[0]!] },
      { adults: 3, children: 2 },
    );
    expect(p.lines[1]).toEqual({ label: 'Anak', qty: 2, unitPrice: 750_000, amount: 1_500_000 });
    expect(p.total).toBe(4_500_000);
  });

  it('menunggu bayar: DP dihitung ulang dari total baru dengan persentase beku', () => {
    const p = planPartyChange(
      { ...base, status: 'pending_payment', paid: 0 },
      { adults: 1, children: 0 },
    );
    expect(p.seatDelta).toBe(-3);
    expect(p.total).toBe(1_000_000);
    expect(p.dpAmount).toBe(300_000);
    expect(p.refund).toBe(0);
    expect(p.lines).toHaveLength(1);
  });

  it('mengurangi tanpa melebihi yang dibayar: tanpa refund dan tanpa biaya', () => {
    const p = planPartyChange(base, { adults: 2, children: 0 });
    expect(p.total).toBe(2_000_000);
    expect(p.refund).toBe(0);
    expect(p.fee).toBe(0);
    expect(p.rest).toBe(920_000);
  });

  it('mengurangi di bawah yang dibayar: kelebihan dibagi refund (kebijakan) dan biaya pembatalan', () => {
    const p = planPartyChange({ ...base, paid: 3_600_000 }, { adults: 2, children: 0 });
    // Kelebihan 1.600.000; 50% direfund, 50% menjadi biaya.
    expect(p.refund).toBe(800_000);
    expect(p.fee).toBe(800_000);
    expect(p.lines.at(-1)).toEqual({
      label: FEE_LABEL,
      qty: 1,
      unitPrice: 800_000,
      amount: 800_000,
    });
    expect(p.total).toBe(2_800_000);
    // Setelah refund ditransfer, bersih diterima = total.
    expect(3_600_000 - p.refund).toBe(p.total);
    expect(p.rest).toBe(0);
  });

  it('kebijakan 0% dan 100%; pembulatan ke bawah untuk refund', () => {
    const none = planPartyChange(
      { ...base, paid: 3_600_000, refundPercent: 0 },
      { adults: 2, children: 0 },
    );
    expect(none).toMatchObject({ refund: 0, fee: 1_600_000, total: 3_600_000 });
    const full = planPartyChange(
      { ...base, paid: 3_600_000, refundPercent: 100 },
      { adults: 2, children: 0 },
    );
    expect(full).toMatchObject({ refund: 1_600_000, fee: 0, total: 2_000_000 });
    expect(full.lines.some((l) => l.label === FEE_LABEL)).toBe(false);
    const odd = planPartyChange(
      { ...base, paid: 2_000_001, refundPercent: 33 },
      { adults: 2, children: 0 },
    );
    expect(odd.refund).toBe(0);
    expect(odd.fee).toBe(1);
  });

  it('baris lain (biaya dari perubahan sebelumnya) dibawa apa adanya', () => {
    const p = planPartyChange(
      {
        ...base,
        priceLines: [
          ...base.priceLines,
          { label: FEE_LABEL, qty: 1, unitPrice: 100_000, amount: 100_000 },
        ],
      },
      { adults: 3, children: 1 },
    );
    expect(p.total).toBe(3_700_000);
    expect(p.lines.filter((l) => l.label === FEE_LABEL)).toHaveLength(1);
  });
});

describe('kelebihan bayar yang sudah diputuskan', () => {
  it('pengurangan berikutnya hanya memperhitungkan selisih baru', () => {
    // 2 dewasa x 1 juta, sudah bayar 3 juta (refund 1 juta sebelumnya ditolak), lalu tinggal 1 dewasa.
    const plan = planPartyChange(
      {
        status: 'confirmed',
        adults: 2,
        children: 0,
        priceLines: [{ label: 'Dewasa', qty: 2, unitPrice: 1_000_000, amount: 2_000_000 }],
        dpPercent: 30,
        dpAmount: 600_000,
        paid: 3_000_000,
        childUnitNow: 500_000,
        refundPercent: 50,
      },
      { adults: 1, children: 0 },
    );
    expect(plan).toMatchObject({ refund: 500_000, fee: 500_000, total: 1_500_000, rest: 0 });
  });
});

describe('planPartyChange: total di bawah DP yang sudah dibayar', () => {
  it('DP Confirmed dibatasi total baru (tidak melanggar bookings_amounts)', () => {
    // 4 dewasa x 2.000.000, DP 30% = 2.400.000 sudah dibayar; kurangi jadi 1 dewasa.
    const p = planPartyChange(
      {
        ...base,
        adults: 4,
        children: 0,
        priceLines: [{ label: 'Dewasa', qty: 4, unitPrice: 2_000_000, amount: 8_000_000 }],
        dpAmount: 2_400_000,
        paid: 2_400_000,
        refundPercent: 50,
      },
      { adults: 1, children: 0 },
    );
    expect(p.dpAmount).toBeLessThanOrEqual(p.total);
    expect(p.dpAmount).toBe(p.total);
    expect(p.refund + p.fee).toBe(400_000);
  });
});
