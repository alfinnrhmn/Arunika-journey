/**
 * Kebijakan waktu pembayaran DP untuk booking Private Trip (dibuat admin dari proposal yang disetujui).
 * Berbeda dari Open Trip: tidak ada kursi yang ditahan, jadi batasnya hari, bukan menit. Angkanya USULAN;
 * klien menentukan angka final ("batas waktu pembayaran" di proposal masih [ditentukan klien]). Sengaja berupa
 * konstanta bernama dan bukan Pengaturan, sampai klien memutuskan dan Pengaturan punya kolomnya.
 */

/** Batas bayar DP sejak booking dibuat. */
export const PRIVATE_DP_DEADLINE_HOURS = 72;

/** Perpanjangan batas bayar bila bukti transfer ditolak, agar pelanggan sempat mengunggah ulang. */
export const PRIVATE_DP_RETRY_HOURS = 48;
