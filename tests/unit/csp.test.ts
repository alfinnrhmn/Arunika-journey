import { describe, expect, it } from 'vitest';
import { applyCsp, buildCsp, cspMode, parseCspReport, scrub } from '../../src/server/csp';

const html = () => new Response('<p>', { headers: { 'content-type': 'text/html; charset=utf-8' } });

describe('CSP', () => {
  it('bawaan mode lapor; off dan enforce dihormati; nilai asing = lapor', () => {
    expect(cspMode({})).toBe('report-only');
    expect(cspMode({ CSP_MODE: ' ENFORCE ' })).toBe('enforce');
    expect(cspMode({ CSP_MODE: 'off' })).toBe('off');
    expect(cspMode({ CSP_MODE: 'ya' })).toBe('report-only');
    expect(applyCsp(html(), {}).headers.has('content-security-policy-report-only')).toBe(true);
    expect(applyCsp(html(), {}).headers.has('content-security-policy')).toBe(false);
    expect(applyCsp(html(), { CSP_MODE: 'enforce' }).headers.has('content-security-policy')).toBe(
      true,
    );
    expect([...applyCsp(html(), { CSP_MODE: 'off' }).headers.keys()]).toEqual(['content-type']);
  });

  it('hanya respons HTML', () => {
    const pdf = new Response('x', { headers: { 'content-type': 'application/pdf' } });
    expect(applyCsp(pdf, {}).headers.has('content-security-policy-report-only')).toBe(false);
  });

  it('kebijakan: sumber utama, Turnstile, basis media publik bila diisi (asal saja)', () => {
    const base = buildCsp({});
    expect(base).toContain("default-src 'self'");
    expect(base).toContain("object-src 'none'");
    expect(base).toContain('frame-src https://challenges.cloudflare.com');
    expect(base).toContain('report-uri /csp-report');
    expect(buildCsp({ PUBLIC_MEDIA_BASE: 'https://media.contoh.id/sub/' })).toContain(
      'https://media.contoh.id;',
    );
    expect(buildCsp({ PUBLIC_MEDIA_BASE: "x'; script-src *" })).toBe(base);
  });

  it('laporan: token dan kode tidak ikut ke log', () => {
    expect(scrub('https://x.id/pesanan/ARJ-2612-0001?t=rahasia')).toBe('https://x.id/pesanan');
    expect(scrub('inline')).toBe('inline');
    expect(scrub(42)).toBe('');
    const old = parseCspReport({
      'csp-report': {
        'violated-directive': "script-src 'self'",
        'blocked-uri': 'https://jahat.example/a.js?k=1',
        'document-uri': 'https://x.id/ulasan?t=token',
      },
    });
    expect(old).toEqual([
      {
        directive: 'script-src',
        blocked: 'https://jahat.example/a.js',
        page: 'https://x.id/ulasan',
      },
    ]);
    const modern = parseCspReport([
      {
        type: 'csp-violation',
        body: { effectiveDirective: 'img-src', blockedURL: 'data', documentURL: 'https://x.id/' },
      },
    ]);
    expect(modern).toEqual([{ directive: 'img-src', blocked: 'data', page: 'https://x.id' }]);
    expect(parseCspReport('sampah')).toEqual([]);
    expect(parseCspReport(null)).toEqual([]);
    expect(
      parseCspReport(Array.from({ length: 50 }, () => ({ 'effective-directive': 'img-src' }))),
    ).toHaveLength(10);
  });
});
