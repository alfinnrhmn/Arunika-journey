import { can, type Ability, type Role } from '../../server/auth/permissions';

/**
 * Menu sidebar. Hanya menu yang punya halaman (`href`) yang bisa diklik; sisanya tampil sesuai desain tetapi
 * tidak bisa diklik ("segera") supaya tidak ada tautan 404. Menyembunyikan menu per peran hanya KOSMETIK:
 * izin sebenarnya diperiksa di server pada tiap halaman dan endpoint (`guard`).
 */
export type IconName =
  | 'home'
  | 'calcheck'
  | 'inbox'
  | 'wallet'
  | 'clock'
  | 'package'
  | 'globe'
  | 'calendar'
  | 'layout'
  | 'pencil'
  | 'book'
  | 'camera'
  | 'user'
  | 'filecheck'
  | 'images'
  | 'users'
  | 'sliders'
  | 'shield';

export interface NavItem {
  key: string;
  label: string;
  icon: IconName;
  /** Ada = halaman aktif. Tidak ada = "segera". */
  href?: string;
  ability: Ability;
}

const GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Operasional',
    items: [
      {
        key: 'ringkasan',
        label: 'Ringkasan',
        icon: 'home',
        href: '/dashboard',
        ability: 'ringkasan.lihat',
      },
      {
        key: 'reservasi',
        label: 'Reservasi',
        icon: 'calcheck',
        href: '/dashboard/reservasi',
        ability: 'reservasi.kelola',
      },
      {
        key: 'request',
        label: 'Request Private Trip',
        icon: 'inbox',
        href: '/dashboard/request',
        ability: 'request.kelola',
      },
      {
        key: 'pembayaran',
        label: 'Pembayaran',
        icon: 'wallet',
        href: '/dashboard/pembayaran',
        ability: 'pembayaran.verifikasi',
      },
      {
        key: 'refund',
        label: 'Refund',
        icon: 'wallet',
        href: '/dashboard/refund',
        ability: 'pembayaran.verifikasi',
      },
      {
        key: 'kotak-masuk',
        label: 'Kotak Masuk',
        icon: 'clock',
        href: '/dashboard/kotak-masuk',
        ability: 'pesan.kelola',
      },
    ],
  },
  {
    label: 'Katalog',
    items: [
      {
        key: 'paket',
        label: 'Paket Trip',
        icon: 'package',
        href: '/dashboard/paket',
        ability: 'paket.konten',
      },
      {
        key: 'destinasi',
        label: 'Destinasi',
        icon: 'globe',
        href: '/dashboard/destinasi',
        ability: 'paket.konten',
      },
      {
        key: 'jadwal',
        label: 'Jadwal dan Kuota',
        icon: 'calendar',
        href: '/dashboard/jadwal',
        ability: 'jadwal.kelola',
      },
    ],
  },
  {
    label: 'Konten (CMS)',
    items: [
      {
        key: 'halaman',
        label: 'Halaman',
        icon: 'layout',
        ability: 'konten.kelola',
        href: '/dashboard/halaman',
      },
      // Di desain ada menu Post terpisah; fiturnya kini ditangani Journal.
      { key: 'post', label: 'Post', icon: 'pencil', ability: 'konten.kelola' },
      {
        key: 'journal',
        label: 'Journal',
        icon: 'book',
        ability: 'konten.kelola',
        href: '/dashboard/journal',
      },
      {
        key: 'dokumentasi',
        label: 'Dokumentasi',
        icon: 'camera',
        ability: 'konten.kelola',
        href: '/dashboard/dokumentasi',
      },
      {
        key: 'testimoni',
        label: 'Testimoni',
        icon: 'user',
        ability: 'konten.kelola',
        href: '/dashboard/testimoni',
      },
      {
        key: 'legal',
        label: 'Dokumen Legal',
        icon: 'filecheck',
        ability: 'legal.draf',
        href: '/dashboard/legal',
      },
      {
        key: 'media',
        label: 'Pustaka Media',
        icon: 'images',
        href: '/dashboard/media',
        ability: 'konten.kelola',
      },
    ],
  },
  {
    label: 'Sistem',
    items: [
      {
        key: 'pengguna',
        label: 'Pengguna dan Peran',
        icon: 'users',
        href: '/dashboard/pengguna',
        ability: 'pengguna.kelola',
      },
      {
        key: 'pengaturan',
        label: 'Pengaturan',
        icon: 'sliders',
        href: '/dashboard/pengaturan',
        ability: 'pengaturan.kelola',
      },
      {
        key: 'audit',
        label: 'Log Audit',
        icon: 'shield',
        href: '/dashboard/audit',
        ability: 'audit.lihat',
      },
    ],
  },
];

/** Grup menu yang boleh dilihat peran ini; grup tanpa item dibuang. Kosmetik, bukan kontrol akses. */
export function navFor(role: Role) {
  return GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => can(role, i.ability)) })).filter(
    (g) => g.items.length > 0,
  );
}
