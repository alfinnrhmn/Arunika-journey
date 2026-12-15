// @ts-check
import { defineConfig, envField } from 'astro/config';
import node from '@astrojs/node';
import preact from '@astrojs/preact';
import tailwindcss from '@tailwindcss/vite';

// https://astro.build/config
export default defineConfig({
  output: 'server',
  // Badan permintaan dibatasi 8 MiB (bawaan adaptor 1 GiB): unggahan terbesar (foto/bukti) 5 MiB ditambah isian form.
  // Tanpa batas, satu klien anonim bisa mengirim badan chunked raksasa yang disangga penuh di memori.
  adapter: node({ mode: 'standalone', bodySizeLimit: 8 * 1024 * 1024 }),
  integrations: [preact({ compat: true })],
  security: {
    checkOrigin: true,
    // Di belakang proxy (Caddy) Astro hanya memakai header Host dan X-Forwarded-* bila host-nya diizinkan di sini.
    // Tanpa ini alamat situs dibaca "localhost": semua form ditolak 403 dan semua pengunjung berbagi satu IP.
    // Semua host diterima karena domain baru diketahui saat rilis; yang membatasi host adalah Caddy (hanya
    // melayani SITE_HOST, port aplikasi tidak dipublikasikan). Tautan di email tetap dari PUBLIC_SITE_URL.
    allowedDomains: [{}],
  },
  // ClientRouter (dashboard) memuat ulang tautan saat disorot bila prefetch aktif; halaman dashboard berat dan
  // sebagian GET membaca data staf, jadi dimuat hanya saat diklik.
  prefetch: false,
  vite: {
    plugins: [tailwindcss()],
    build: {
      // Skrip kecil tidak boleh disisipkan inline sebagai modul: ClientRouter (transisi halaman dashboard) menunggu
      // modul inline dengan menyisipkan <script src="data:...">, yang dilarang CSP (script-src tanpa data:).
      // Dengan batas 0 semua skrip halaman menjadi berkas sendiri; CSP tidak perlu dilonggarkan.
      assetsInlineLimit: 0,
    },
    // GSAP dimuat dengan import() dinamis (src/lib/motion), sehingga Vite baru "menemukannya" saat halaman
    // pertama dibuka, lalu mengoptimasi ulang dan memuat ulang halaman; browser yang sudah terbuka bisa
    // mendapat 504 "Outdated Optimize Dep" dan efek gerak mati diam-diam. Didaftarkan di sini agar dioptimasi
    // sejak server dev dinyalakan. Hanya berlaku di mode dev.
    optimizeDeps: { include: ['gsap', 'gsap/ScrollTrigger'] },
  },
  env: {
    schema: {
      PUBLIC_SITE_URL: envField.string({
        context: 'client',
        access: 'public',
        default: 'http://localhost:4321',
      }),
      DATABASE_URL: envField.string({ context: 'server', access: 'secret', optional: true }),
      BETTER_AUTH_SECRET: envField.string({ context: 'server', access: 'secret', optional: true }),
    },
  },
});
