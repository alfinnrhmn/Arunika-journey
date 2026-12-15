/**
 * Sakelar dashboard: `DASHBOARD_ENABLED`.
 *
 * - Kosong atau tidak diisi = hidup (perilaku bawaan, tidak mengubah yang sudah berjalan).
 * - `true`, `1`, `on`, `yes` = hidup.
 * - Nilai lain apa pun (`false`, `0`, `off`, `no`, atau salah ketik) = mati. Sengaja tertutup: salah ketik tidak
 *   boleh membuat dashboard yang dimaksud mati justru tetap terbuka.
 *
 * Saat mati, semua alamat `/dashboard` dijawab "tidak ditemukan" sebelum sesi, database, atau halaman apa pun
 * disentuh. Kodenya tetap ada di repo; menyalakan kembali cukup mengubah nilai dan memulai ulang aplikasi.
 * Bagian publik (booking, Cek Status, halaman pesanan, Private Trip) tidak terpengaruh.
 */
const ON = new Set(['true', '1', 'on', 'yes']);

export function dashboardEnabled(env: { DASHBOARD_ENABLED?: string }): boolean {
  const value = env.DASHBOARD_ENABLED?.trim().toLowerCase();
  if (!value) return true;
  return ON.has(value);
}

export const isDashboardPath = (pathname: string) =>
  pathname === '/dashboard' || pathname.startsWith('/dashboard/');
