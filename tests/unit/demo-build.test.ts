import { describe, expect, it } from 'vitest';
import {
  bookingCodeFrom,
  dynamicAssetsIn,
  fileFor,
  linksIn,
  openSchedules,
  pagePath,
  prepareHtml,
} from '../../scripts/demo/lib';

const ORIGIN = 'http://127.0.0.1:4398';

describe('build situs demo: alamat', () => {
  it('menerima halaman publik dan membuang query serta hash', () => {
    expect(pagePath('/trips?batas=24#x', ORIGIN)).toBe('/trips');
    expect(pagePath('/trips/', ORIGIN)).toBe('/trips');
    expect(pagePath('/', ORIGIN)).toBe('/');
    expect(pagePath(`${ORIGIN}/about`, ORIGIN)).toBe('/about');
  });

  it('melewati dashboard, alur bertoken, berkas, dan situs lain', () => {
    for (const p of [
      '/dashboard',
      '/dashboard/masuk',
      '/booking/x/jadwal',
      '/pesanan/ARJ-2612-0001',
      '/beri-tahu/satu-klik',
      '/private-trip/proposal/abc',
      '/ulasan',
      '/healthz',
      '/foto/a.jpg',
      '/brosur.pdf',
      'https://contoh.example/trips',
    ]) {
      expect(pagePath(p, ORIGIN)).toBeNull();
    }
    // Awalan harus utuh: /dashboardku bukan dashboard.
    expect(pagePath('/dashboardku', ORIGIN)).toBe('/dashboardku');
  });

  it('memetakan alamat ke berkas dan menolak alamat tidak aman', () => {
    expect(fileFor('/')).toBe('index.html');
    expect(fileFor('/trips/bromo')).toBe('trips/bromo/index.html');
    expect(fileFor('/trips/bromo/')).toBe('trips/bromo/index.html');
    expect(fileFor('/foto/a.jpg')).toBe('foto/a.jpg');
    expect(fileFor('/trips?x=1')).toBe('trips/index.html');
    expect(() => fileFor('/foto/../../rahasia')).toThrow();
    expect(() => fileFor('/%2e%2e/rahasia')).toThrow();
  });
});

describe('build situs demo: isi HTML', () => {
  it('mengambil tautan sama-situs saja', () => {
    const html =
      '<a href="/trips">a</a><a href="//cdn.example/x">b</a><a href="https://x.example">c</a><a href="/a?b=1&amp;c=2">d</a>';
    expect(linksIn(html).sort()).toEqual(['/a?b=1&c=2', '/trips']);
  });

  it('mengambil gambar dinamis /foto dan /media, termasuk di srcset dan style', () => {
    const html =
      '<img srcset="/foto/a/480.webp 480w, /foto/a/1600.jpg 1600w"><div style="background:url(/media/ab12/x.webp)"></div>';
    expect(dynamicAssetsIn(html).sort()).toEqual([
      '/foto/a/1600.jpg',
      '/foto/a/480.webp',
      '/media/ab12/x.webp',
    ]);
  });

  it('mengambil jadwal yang masih bisa dipilih, sesuai urutan', () => {
    const html =
      '<input type="radio" name="jadwal" value="s1" disabled><input name="jadwal" type="radio" value="s2">' +
      '<input type="number" name="peserta" value="2"><input type="radio" value="s3" name="jadwal">';
    expect(openSchedules(html)).toEqual(['s2', 's3']);
    expect(openSchedules('<p>tidak ada</p>')).toEqual([]);
  });

  it('mengambil kode pesanan dari alamat pengalihan', () => {
    expect(bookingCodeFrom('/pesanan/ARJ-2612-0013')).toBe('ARJ-2612-0013');
    expect(bookingCodeFrom('/cek-status')).toBeNull();
    expect(bookingCodeFrom(null)).toBeNull();
  });

  it('menyiapkan HTML: alamat server dibuang, noindex dan skrip demo dipasang sekali', () => {
    const html =
      '<html><head><link rel="canonical" href="http://127.0.0.1:4398/trips"></head><body>x</body></html>';
    const out = prepareHtml(html, ORIGIN);
    expect(out).not.toContain('127.0.0.1');
    expect(out).toContain('href="/trips"');
    expect(out).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(out.match(/\/demo\.js/g)).toHaveLength(1);
    // Diulang tidak menggandakan.
    expect(prepareHtml(out, ORIGIN)).toBe(out);
  });

  it('mengganti hitung mundur asli supaya contoh tidak pernah "Waktu habis"', () => {
    const html =
      '<head></head><body><div class="bs-count" data-countdown="2026-12-15T17:23:12.942Z">x</div></body>';
    const out = prepareHtml(html, ORIGIN);
    expect(out).not.toContain('data-countdown');
    expect(out).toContain('data-demo-countdown');
  });
});
