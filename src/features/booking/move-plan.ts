import { dpFor, type PriceLine } from '../pricing/pricing';
import { ADULT_LABEL, CHILD_LABEL, newSurplus } from './party-plan';

/**
 * Harga baru saat pindah jadwal (murni, tanpa I/O): dipakai pratinjau di dashboard dan transaksi pindah, jadi angkanya
 * selalu sama. Semua rupiah bilangan bulat. Aturan bisnis (bawaan umum, ditetapkan pemilik 2026-12-04):
 *  - Harga per orang dewasa mengikuti harga jadwal TUJUAN (harga khusus jadwal, atau harga paket). Harga anak yang
 *    tersimpan tetap, kecuali paket tidak punya harga anak (anak membayar harga dewasa), maka ikut harga dewasa baru.
 *    Baris lain (mis. biaya pembatalan peserta) dibawa apa adanya.
 *  - Jadwal tujuan lebih mahal: total naik, selisihnya menjadi bagian sisa tagihan (pelunasan).
 *  - Jadwal tujuan lebih murah: total turun; uang yang sudah masuk di atas total baru dikembalikan PENUH (bukan
 *    pembatalan, jadi tanpa potongan kebijakan) sebagai refund yang menunggu persetujuan Owner. Yang diajukan hanya
 *    kelebihan BARU dari pindah ini (lihat `newSurplus`).
 *  - Menunggu bayar: DP dihitung ulang dari total baru dengan persentase DP yang beku. Sudah membayar DP: DP tetap.
 *  - Booking lama tanpa baris harga "Dewasa" tidak diubah harganya (tidak ada dasar hitung yang aman).
 */
export interface MovePlanInput {
  status: 'pending_payment' | 'confirmed' | 'needs_attention';
  priceLines: readonly PriceLine[];
  /** Total yang tersimpan sekarang. */
  total: number;
  dpPercent: number;
  dpAmount: number;
  /** Uang bersih yang sudah masuk (lihat `paidAndRest`). */
  paid: number;
  /** Harga dewasa jadwal tujuan. */
  adultUnitNew: number;
  /** Paket tanpa harga anak: anak membayar harga dewasa, jadi ikut harga baru. */
  childFollowsAdult: boolean;
}

export interface MovePlan {
  lines: PriceLine[];
  total: number;
  /** Total baru − total lama (positif = lebih mahal). */
  difference: number;
  dpAmount: number;
  /** Kelebihan bayar yang dikembalikan (menunggu Owner). */
  refund: number;
  /** Sisa tagihan setelah pindah (sebelum refund ditransfer). */
  rest: number;
}

export function planMove(input: MovePlanInput): MovePlan {
  if (!input.priceLines.some((l) => l.label === ADULT_LABEL)) {
    return {
      lines: input.priceLines.map((l) => ({ ...l })),
      total: input.total,
      difference: 0,
      dpAmount: input.dpAmount,
      refund: 0,
      rest: Math.max(0, input.total - input.paid),
    };
  }
  const oldTotal = input.total;
  if (!Number.isSafeInteger(input.adultUnitNew) || input.adultUnitNew < 0) {
    throw new RangeError('harga dewasa jadwal tujuan harus bilangan bulat >= 0');
  }
  const lines = input.priceLines.map((l): PriceLine => {
    const follows = l.label === ADULT_LABEL || (l.label === CHILD_LABEL && input.childFollowsAdult);
    if (!follows) return { ...l };
    return { ...l, unitPrice: input.adultUnitNew, amount: l.qty * input.adultUnitNew };
  });
  const total = lines.reduce((s, l) => s + l.amount, 0);
  if (!Number.isSafeInteger(total)) throw new RangeError('total melebihi batas bilangan aman');

  // Confirmed: DP yang sudah dibayar tidak diubah, tetapi tidak boleh melebihi total baru (CHECK `bookings_amounts`).
  const dpAmount =
    input.status === 'pending_payment'
      ? dpFor(total, input.dpPercent)
      : Math.min(input.dpAmount, total);
  const refund = input.status === 'pending_payment' ? 0 : newSurplus(input.paid, oldTotal, total);
  return {
    lines,
    total,
    difference: total - oldTotal,
    dpAmount,
    refund,
    rest: Math.max(0, total - input.paid),
  };
}
