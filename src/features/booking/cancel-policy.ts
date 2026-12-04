/**
 * Kebijakan batal bertingkat (murni, tanpa database). Tiap tingkat berlaku untuk pembatalan yang dilakukan
 * `fromDays` sampai `toDays` hari sebelum berangkat (`toDays` kosong = tanpa batas atas) dan mengembalikan
 * `refundPercent` persen dari yang SUDAH DIBAYAR. Bila beberapa tingkat cocok, yang paling spesifik
 * (`fromDays` terbesar) dipakai; tanpa tingkat yang cocok, refund 0%.
 *
 * Angka bawaan di bawah ditetapkan pemilik: 30 hari atau lebih = 100% (2026-12-03), tingkat lain bawaan umum
 * (2026-12-04), dan dipakai juga oleh teks Kebijakan Pembatalan dan Refund. Kebijakan yang tersimpan di tabel
 * `cancellation_policies` (versi tertinggi, atau yang tercatat di booking) selalu didahulukan; bila Owner mengubahnya
 * di Pengaturan, teks legal ikut diperbarui.
 */
export interface CancelTier {
  fromDays: number;
  toDays: number | null;
  refundPercent: number;
}

export const DEFAULT_TIERS: readonly CancelTier[] = [
  { fromDays: 30, toDays: null, refundPercent: 100 },
  { fromDays: 14, toDays: 29, refundPercent: 50 },
  { fromDays: 7, toDays: 13, refundPercent: 25 },
  { fromDays: 0, toDays: 6, refundPercent: 0 },
];

/** Selisih hari kalender (b − a) antara dua tanggal YYYY-MM-DD; negatif bila b sebelum a. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Persentase refund untuk pembatalan `daysBefore` hari sebelum berangkat (negatif = sudah berangkat: 0%). */
export function refundPercentFor(tiers: readonly CancelTier[], daysBefore: number): number {
  if (daysBefore < 0) return 0;
  let best: CancelTier | null = null;
  for (const t of tiers) {
    if (daysBefore < t.fromDays) continue;
    if (t.toDays !== null && daysBefore > t.toDays) continue;
    if (!best || t.fromDays > best.fromDays) best = t;
  }
  return best ? clampPercent(best.refundPercent) : 0;
}

/** Nominal refund (rupiah bulat, dibulatkan ke bawah) dari jumlah yang sudah dibayar. */
export function refundAmountFor(paid: number, percent: number): number {
  return Math.floor((Math.max(0, paid) * clampPercent(percent)) / 100);
}

const clampPercent = (p: number) => Math.min(100, Math.max(0, Math.trunc(p)));

/** Membaca tingkatan dari kolom jsonb dengan aman; bentuk yang rusak diabaikan, bukan dipercaya. */
export function parseTiers(raw: unknown): CancelTier[] {
  if (!Array.isArray(raw)) return [];
  const out: CancelTier[] = [];
  for (const t of raw) {
    if (!t || typeof t !== 'object') continue;
    const { fromDays, toDays, refundPercent } = t as Record<string, unknown>;
    if (!Number.isInteger(fromDays) || (fromDays as number) < 0) continue;
    if (toDays !== null && !Number.isInteger(toDays)) continue;
    if (!Number.isInteger(refundPercent)) continue;
    out.push({
      fromDays: fromDays as number,
      toDays: (toDays as number | null) ?? null,
      refundPercent: clampPercent(refundPercent as number),
    });
  }
  return out;
}

/** Teks ringkas satu tingkat untuk ditampilkan, mis. "14 sampai 29 hari sebelum berangkat: 50%". */
export function tierText(t: CancelTier): string {
  const range =
    t.toDays === null
      ? `${t.fromDays} hari atau lebih sebelum berangkat`
      : t.fromDays === t.toDays
        ? `${t.fromDays} hari sebelum berangkat`
        : `${t.fromDays} sampai ${t.toDays} hari sebelum berangkat`;
  return `${range}: ${t.refundPercent}%`;
}
