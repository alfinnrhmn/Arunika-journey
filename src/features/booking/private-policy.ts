/**
 * Kebijakan waktu pembayaran DP untuk booking Private Trip (dibuat admin dari proposal yang disetujui).
 * Berbeda dari Open Trip: tidak ada kursi yang ditahan, jadi batasnya jam, bukan menit. Angkanya bawaan umum yang
 * ditetapkan pemilik (2026-12-04): DP dalam 72 jam (3 x 24 jam) sejak booking dibuat, diperpanjang 48 jam bila bukti
 * ditolak. Konstanta bernama (bukan Pengaturan) sampai kasus nyata menuntut angka lain.
 */

/** Batas bayar DP sejak booking dibuat. */
export const PRIVATE_DP_DEADLINE_HOURS = 72;

/** Perpanjangan batas bayar bila bukti transfer ditolak, agar pelanggan sempat mengunggah ulang. */
export const PRIVATE_DP_RETRY_HOURS = 48;
