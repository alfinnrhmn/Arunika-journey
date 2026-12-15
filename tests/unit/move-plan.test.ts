import { describe, expect, it } from 'vitest';
import { planMove, type MovePlanInput } from '../../src/features/booking/move-plan';

const base: MovePlanInput = {
  status: 'confirmed',
  priceLines: [{ label: 'Dewasa', qty: 2, unitPrice: 1_000_000, amount: 2_000_000 }],
  total: 2_000_000,
  dpPercent: 30,
  dpAmount: 600_000,
  paid: 600_000,
  adultUnitNew: 1_000_000,
  childFollowsAdult: true,
};

describe('planMove', () => {
  it('harga sama: tidak ada perubahan', () => {
    expect(planMove(base)).toMatchObject({
      total: 2_000_000,
      difference: 0,
      dpAmount: 600_000,
      refund: 0,
      rest: 1_400_000,
    });
  });

  it('lebih mahal: total naik, selisih masuk sisa, DP yang sudah dibayar tetap', () => {
    expect(planMove({ ...base, adultUnitNew: 1_200_000 })).toMatchObject({
      total: 2_400_000,
      difference: 400_000,
      dpAmount: 600_000,
      refund: 0,
      rest: 1_800_000,
    });
  });

  it('lebih murah: kelebihan bayar dikembalikan penuh, hanya bagian di atas total baru', () => {
    expect(planMove({ ...base, adultUnitNew: 800_000, paid: 2_000_000 })).toMatchObject({
      total: 1_600_000,
      difference: -400_000,
      refund: 400_000,
      rest: 0,
    });
    // Baru bayar DP: tidak ada kelebihan, sisa tagihan turun.
    expect(planMove({ ...base, adultUnitNew: 800_000 })).toMatchObject({
      total: 1_600_000,
      refund: 0,
      rest: 1_000_000,
    });
  });

  it('menunggu bayar: DP dihitung ulang dari total baru, tanpa refund', () => {
    expect(
      planMove({ ...base, status: 'pending_payment', paid: 0, adultUnitNew: 1_200_000 }),
    ).toMatchObject({ total: 2_400_000, dpAmount: 720_000, refund: 0 });
  });

  it('anak: ikut harga dewasa baru bila paket tanpa harga anak; harga anak sendiri tetap; baris lain dibawa', () => {
    const lines = [
      { label: 'Dewasa', qty: 1, unitPrice: 1_000_000, amount: 1_000_000 },
      { label: 'Anak', qty: 1, unitPrice: 500_000, amount: 500_000 },
      { label: 'Biaya pembatalan peserta', qty: 1, unitPrice: 50_000, amount: 50_000 },
    ];
    const own = planMove({
      ...base,
      priceLines: lines,
      total: 1_550_000,
      adultUnitNew: 1_200_000,
      childFollowsAdult: false,
    });
    expect(own.lines.map((l) => l.amount)).toEqual([1_200_000, 500_000, 50_000]);
    expect(own.difference).toBe(200_000);
    const follow = planMove({
      ...base,
      priceLines: lines,
      total: 1_550_000,
      adultUnitNew: 1_200_000,
      childFollowsAdult: true,
    });
    expect(follow.lines.map((l) => l.amount)).toEqual([1_200_000, 1_200_000, 50_000]);
  });

  it('booking lama tanpa baris Dewasa: harga tidak diubah', () => {
    expect(
      planMove({ ...base, priceLines: [], total: 2_000_000, adultUnitNew: 5_000_000 }),
    ).toMatchObject({ total: 2_000_000, difference: 0, refund: 0, rest: 1_400_000 });
  });
});

describe('kelebihan bayar yang sudah diputuskan', () => {
  // Sudah bayar 3 juta, total 2 juta: refund 1 juta sebelumnya ditolak.
  const held = {
    status: 'confirmed' as const,
    priceLines: [{ label: 'Dewasa', qty: 1, unitPrice: 2_000_000, amount: 2_000_000 }],
    total: 2_000_000,
    dpPercent: 30,
    dpAmount: 600_000,
    paid: 3_000_000,
    childFollowsAdult: false,
  };

  it('pindah lebih murah: hanya selisih baru yang diajukan', () => {
    expect(planMove({ ...held, adultUnitNew: 1_500_000 }).refund).toBe(500_000);
  });

  it('harga sama: tidak ada yang diajukan lagi', () => {
    expect(planMove({ ...held, adultUnitNew: 2_000_000 }).refund).toBe(0);
  });

  it('pindah lebih mahal: uang yang ditolak tetap menutup tagihan', () => {
    expect(planMove({ ...held, adultUnitNew: 3_500_000 })).toMatchObject({
      refund: 0,
      rest: 500_000,
    });
  });
});

describe('planMove: total baru di bawah DP yang sudah dibayar', () => {
  it('DP Confirmed dibatasi total baru', () => {
    const p = planMove({
      ...base,
      priceLines: [{ label: 'Dewasa', qty: 4, unitPrice: 2_000_000, amount: 8_000_000 }],
      total: 8_000_000,
      dpAmount: 2_400_000,
      paid: 2_400_000,
      adultUnitNew: 400_000,
    });
    expect(p.total).toBe(1_600_000);
    expect(p.dpAmount).toBe(1_600_000);
    expect(p.refund).toBe(800_000);
  });
});
