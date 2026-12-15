import { dpFor, type PriceLine } from '../pricing/pricing';

/**
 * Rencana ubah jumlah peserta (murni, tanpa I/O): dipakai pratinjau di dashboard dan transaksi yang menyimpannya, jadi
 * angkanya selalu sama. Semua rupiah bilangan bulat. Aturan bisnis (bawaan umum, ditetapkan pemilik 2026-12-04):
 *  - Harga per orang BEKU: baris "Dewasa"/"Anak" yang tersimpan di booking dipakai lagi. Anak yang ditambahkan pada
 *    booking tanpa baris anak memakai harga anak paket saat ini (`childUnitNow`).
 *  - Baris lain (mis. biaya pembatalan dari perubahan sebelumnya) dibawa apa adanya.
 *  - Menunggu bayar: DP dihitung ulang dari total baru dengan persentase DP yang beku (belum ada uang masuk).
 *  - Confirmed: DP tidak diubah (sudah dibayar). Uang yang sudah masuk (`paid`, bersih) tetap menutup total baru; hanya
 *    KELEBIHAN BARU dari perubahan ini (lihat `newSurplus`) yang diperlakukan sebagai pembatalan sebagian: `refundPercent` dari kelebihan diajukan sebagai refund
 *    (menunggu Owner), sisanya menjadi baris "Biaya pembatalan peserta" sehingga total = yang dibayar − refund.
 */
export const ADULT_LABEL = 'Dewasa';
export const CHILD_LABEL = 'Anak';
export const FEE_LABEL = 'Biaya pembatalan peserta';

/**
 * Kelebihan bayar yang BARU timbul karena total turun dari `oldTotal` ke `newTotal`. Kelebihan yang sudah ada
 * sebelumnya sudah diputuskan Owner (refund ditolak, atau disetujui lebih kecil): tidak diajukan lagi, tetapi tetap
 * dihitung sebagai uang pemesan, jadi menutup tagihan bila total naik lagi. Aturan ditetapkan pemilik 2026-12-14.
 */
export function newSurplus(paid: number, oldTotal: number, newTotal: number) {
  return Math.max(0, Math.max(0, paid - newTotal) - Math.max(0, paid - oldTotal));
}

export interface PartyPlanInput {
  status: 'pending_payment' | 'confirmed';
  adults: number;
  children: number;
  priceLines: readonly PriceLine[];
  dpPercent: number;
  dpAmount: number;
  /** Uang bersih yang sudah masuk (lihat `paidAndRest`). */
  paid: number;
  /** Harga anak paket saat ini; dipakai hanya bila booking belum punya baris anak. */
  childUnitNow: number;
  /** Persentase kebijakan batal hari ini (0-100). */
  refundPercent: number;
}

export interface PartyPlan {
  adults: number;
  children: number;
  seatCount: number;
  /** Positif = kursi ditambah, negatif = kursi dilepas. */
  seatDelta: number;
  lines: PriceLine[];
  total: number;
  dpAmount: number;
  /** Refund yang diajukan (menunggu Owner). */
  refund: number;
  /** Biaya pembatalan yang ditambahkan sebagai baris harga. */
  fee: number;
  /** Sisa tagihan setelah perubahan (sebelum refund ditransfer). */
  rest: number;
}

export function planPartyChange(
  input: PartyPlanInput,
  party: { adults: number; children: number },
): PartyPlan {
  const adultLine = input.priceLines.find((l) => l.label === ADULT_LABEL);
  const childLine = input.priceLines.find((l) => l.label === CHILD_LABEL);
  if (!adultLine) throw new RangeError('Booking tanpa baris harga dewasa');
  const adultUnit = adultLine.unitPrice;
  const childUnit = childLine?.unitPrice ?? input.childUnitNow;
  const others = input.priceLines.filter((l) => l.label !== ADULT_LABEL && l.label !== CHILD_LABEL);

  const lines: PriceLine[] = [
    {
      label: ADULT_LABEL,
      qty: party.adults,
      unitPrice: adultUnit,
      amount: party.adults * adultUnit,
    },
  ];
  if (party.children > 0) {
    lines.push({
      label: CHILD_LABEL,
      qty: party.children,
      unitPrice: childUnit,
      amount: party.children * childUnit,
    });
  }
  lines.push(...others.map((l) => ({ ...l })));
  let total = lines.reduce((s, l) => s + l.amount, 0);

  let refund = 0;
  let fee = 0;
  let dpAmount = input.dpAmount;
  if (input.status === 'pending_payment') {
    dpAmount = dpFor(total, input.dpPercent);
  } else if (input.paid > total) {
    const oldTotal = input.priceLines.reduce((s, l) => s + l.amount, 0);
    const excess = newSurplus(input.paid, oldTotal, total);
    const pct = Math.min(100, Math.max(0, Math.trunc(input.refundPercent)));
    refund = Math.floor((excess * pct) / 100);
    fee = excess - refund;
    if (fee > 0) {
      lines.push({ label: FEE_LABEL, qty: 1, unitPrice: fee, amount: fee });
      total += fee;
    }
  }
  if (!Number.isSafeInteger(total)) throw new RangeError('total melebihi batas bilangan aman');

  const seatCount = party.adults + party.children;
  return {
    adults: party.adults,
    children: party.children,
    seatCount,
    seatDelta: seatCount - (input.adults + input.children),
    lines,
    total,
    // Total yang turun di bawah DP yang sudah dibayar: DP dibatasi total (CHECK `bookings_amounts`).
    dpAmount: Math.min(dpAmount, total),
    refund,
    fee,
    rest: Math.max(0, total - input.paid),
  };
}
