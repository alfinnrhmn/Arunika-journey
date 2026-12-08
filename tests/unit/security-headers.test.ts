import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applySecurityHeaders, HSTS, SECURITY_HEADERS } from '../../src/server/security-headers';

const HTTPS = { PUBLIC_SITE_URL: 'https://contoh.example' };

describe('header keamanan aplikasi', () => {
  it('mengisi semua header dasar, termasuk pada respons bukan HTML', () => {
    const res = applySecurityHeaders(new Response('{}'), HTTPS);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(res.headers.get(name)).toBe(value);
    }
    expect(res.headers.get('Strict-Transport-Security')).toBe(HSTS);
  });

  it('tidak menimpa nilai yang sudah dipasang halaman', () => {
    const res = applySecurityHeaders(
      new Response('', { headers: { 'referrer-policy': 'no-referrer' } }),
      HTTPS,
    );
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
  });

  it('tidak memasang HSTS bila situs bukan HTTPS', () => {
    for (const env of [{}, { PUBLIC_SITE_URL: 'http://localhost:4321' }]) {
      const res = applySecurityHeaders(new Response(''), env);
      expect(res.headers.has('Strict-Transport-Security')).toBe(false);
    }
  });

  // Tanpa awalan `?`, Caddy menimpa nilai aplikasi. Satu `header` per baris: beberapa `?` dalam satu blok
  // berbagi syarat, sehingga satu header yang sudah ada bisa membatalkan semua cadangan.
  it('Caddyfile hanya mengisi yang belum ada, dengan nilai yang sama', () => {
    const caddy = readFileSync('deploy/Caddyfile', 'utf8');
    for (const [name, value] of Object.entries({
      ...SECURITY_HEADERS,
      'Strict-Transport-Security': HSTS,
    })) {
      expect(caddy).toContain(`header ?${name} "${value}"`);
    }
  });
});
