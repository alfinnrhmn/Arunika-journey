import { photoSize } from '../components/trips/photo-size';
import { THUMB_WIDTH, type PhotoRef } from '../features/media/thumb';

/**
 * Foto sementara. Desain memakai foto stok yang di-host di Doop; URL ini HANYA untuk pengembangan
 * dan harus diganti aset milik klien (CMS Pustaka Media) sebelum rilis. Semua halaman memakai
 * helper ini, jadi penggantian cukup dilakukan di satu tempat.
 */
export const photo = (file: string) => `https://doop.folkastudio.com/a/${file}`;

/**
 * Foto situs (WebP hasil konversi aset Stitch) di public/foto, disajikan lewat /foto/<nama>.webp.
 * Foldernya tidak ikut repo publik (lihat .gitignore): foto dibawa terpisah saat rilis.
 */
export const foto = (nama: string) => `/foto/${nama}.webp`;

/**
 * URL foto dari kunci penyimpanan (storage key) di tabel `media`:
 *  - `media/...`: unggahan Pustaka Media. Dari bucket publik bila `PUBLIC_MEDIA_BASE` terisi (R2 dengan domain
 *    publik), selain itu lewat rute /media/... yang membaca wadah media (disk lokal atau R2).
 *  - `foto/...`: berkas di public (mis. `foto/kawah-ijen.webp` menjadi `/foto/kawah-ijen.webp`).
 *  - lainnya: foto stok lama, dipetakan lewat `photo()`.
 */
export const mediaUrl = (key: string) => {
  if (key.startsWith('media/')) {
    const base = process.env.PUBLIC_MEDIA_BASE?.trim().replace(/\/+$/, '');
    return base ? `${base}/${key}` : `/${key}`;
  }
  return key.startsWith('foto/') ? `/${key}` : photo(key);
};

/**
 * Atribut <img> untuk foto situs: `src` versi terbaik, `srcset` dengan versi kecil (lebar THUMB_WIDTH) agar layar
 * kecil cukup memuat foto ringan, serta width/height asli supaya tata letak tidak melompat. `sizes` menyatakan
 * lebar tampil foto (mis. "(max-width: 760px) 100vw, 50vw").
 */
export function photoImg(p: PhotoRef, sizes: string) {
  const { width, height } =
    p.width && p.height ? { width: p.width, height: p.height } : photoSize(p.key);
  const src = mediaUrl(p.key);
  const srcset =
    p.thumb && width > THUMB_WIDTH
      ? `${mediaUrl(p.thumb)} ${THUMB_WIDTH}w, ${src} ${width}w`
      : undefined;
  return { src, srcset, sizes: srcset ? sizes : undefined, width, height };
}

/** URL versi kecil (untuk gambar ringkasan berukuran kecil); foto asli bila belum ada versi kecil. */
export const photoThumbUrl = (p: PhotoRef) => mediaUrl(p.thumb ?? p.key);
