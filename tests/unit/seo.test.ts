import { describe, expect, it } from 'vitest';
import {
  DISALLOWED_PATHS,
  STATIC_PATHS,
  buildSitemap,
  robotsTxt,
  siteOrigin,
} from '../../src/features/seo';

const req = new URL('http://app:4321/robots.txt');

describe('siteOrigin', () => {
  it('memakai PUBLIC_SITE_URL (asal saja), bukan alamat permintaan internal', () => {
    expect(siteOrigin({ PUBLIC_SITE_URL: 'https://arunikajourney.id/path/' }, req)).toBe(
      'https://arunikajourney.id',
    );
  });
  it('kosong atau rusak: asal permintaan', () => {
    expect(siteOrigin({}, req)).toBe('http://app:4321');
    expect(siteOrigin({ PUBLIC_SITE_URL: '  ' }, req)).toBe('http://app:4321');
    expect(siteOrigin({ PUBLIC_SITE_URL: 'bukan url' }, req)).toBe('http://app:4321');
  });
});

describe('robots.txt', () => {
  const txt = robotsTxt('https://x.id');
  it('menutup area pribadi dan menunjuk sitemap', () => {
    for (const p of [
      '/dashboard',
      '/booking',
      '/pesanan',
      '/cek-status',
      '/ulasan',
      '/beri-tahu',
    ]) {
      expect(txt).toContain(`Disallow: ${p}\n`);
    }
    expect(txt).toContain('Sitemap: https://x.id/sitemap.xml');
  });
  it('tidak menutup form Request a Quote, hanya halaman konfirmasinya', () => {
    expect(DISALLOWED_PATHS).not.toContain('/private-trip/request');
    expect(DISALLOWED_PATHS).toContain('/private-trip/request/konfirmasi');
    expect(STATIC_PATHS).toContain('/private-trip/request');
  });
  it('halaman tetap tidak memuat jalur yang ditutup', () => {
    for (const s of STATIC_PATHS) {
      expect(DISALLOWED_PATHS.some((d) => s === d || s.startsWith(`${d}/`))).toBe(false);
    }
  });
});

describe('buildSitemap', () => {
  it('XML sah: lastmod tanggal, karakter khusus di-escape, duplikat dibuang', () => {
    const xml = buildSitemap('https://x.id', [
      { path: '/', lastmod: new Date('2026-12-05T20:00:00Z') },
      { path: '/a&b' },
      { path: '/' },
      { path: '/rusak', lastmod: new Date('nope') },
    ]);
    expect(xml.startsWith('<?xml')).toBe(true);
    expect(xml).toContain('<loc>https://x.id/</loc><lastmod>2026-12-05</lastmod>');
    expect(xml).toContain('<loc>https://x.id/a&amp;b</loc></url>');
    expect(xml).toContain('<loc>https://x.id/rusak</loc></url>');
    expect(xml.match(/<url>/g)).toHaveLength(3);
  });
});
