import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_BUCKETS,
  _resetRateLimitsForTest,
  clientIp,
  rateLimit,
  rateLimitFail,
  rateLimitPeek,
  rateLimitReset,
  rateLimitSize,
} from '../../src/server/rate-limit';

beforeEach(() => _resetRateLimitsForTest());

describe('rateLimit', () => {
  it('menolak setelah batas, lalu membuka jendela baru setelah waktunya habis', () => {
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) expect(rateLimit('k', 3, 60_000, t0).allowed).toBe(true);
    const blocked = rateLimit('k', 3, 60_000, t0 + 1000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfter).toBe(59);
    expect(rateLimit('k', 3, 60_000, t0 + 60_001).allowed).toBe(true);
  });

  it('kunci terpisah tidak saling memengaruhi', () => {
    rateLimit('a', 1, 60_000, 0);
    expect(rateLimit('a', 1, 60_000, 1).allowed).toBe(false);
    expect(rateLimit('b', 1, 60_000, 1).allowed).toBe(true);
  });

  it('jumlah kunci tidak pernah melebihi batas keras walau semua masih hidup', () => {
    const now = 5_000_000;
    for (let i = 0; i < MAX_BUCKETS + 3_000; i++) rateLimit(`u:${i}`, 5, 600_000, now);
    expect(rateLimitSize()).toBeLessThanOrEqual(MAX_BUCKETS);
    // Kunci terbaru tetap tercatat.
    expect(rateLimitPeek(`u:${MAX_BUCKETS + 2_999}`, 5, now).remaining).toBe(4);
  });

  it('membanjiri kunci baru tidak mereset kunci yang sudah dibatasi', () => {
    const now = 7_000_000;
    for (let i = 0; i < 20; i++) rateLimitFail('login:ip:203.0.113.9', 600_000, now);
    for (let i = 0; i < MAX_BUCKETS * 2; i++) rateLimit(`sampah:${i}`, 5, 600_000, now);
    expect(rateLimitPeek('login:ip:203.0.113.9', 20, now).allowed).toBe(false);
    expect(rateLimitSize()).toBeLessThanOrEqual(MAX_BUCKETS);
  });

  it('rateLimitFail ikut dibatasi dan kunci kedaluwarsa disapu', () => {
    const now = 9_000_000;
    for (let i = 0; i < MAX_BUCKETS + 500; i++) rateLimitFail(`f:${i}`, 600_000, now);
    expect(rateLimitSize()).toBeLessThanOrEqual(MAX_BUCKETS);
    // Semua sudah kedaluwarsa: satu kunci baru menyapu seluruhnya.
    rateLimit('baru', 1, 1000, now + 700_000);
    expect(rateLimitSize()).toBe(1);
  });

  it('peek tidak menambah hitungan; fail menghitung; reset menghapus', () => {
    rateLimitFail('x', 60_000, 0);
    rateLimitFail('x', 60_000, 1);
    expect(rateLimitPeek('x', 2, 2).allowed).toBe(false);
    expect(rateLimitPeek('x', 3, 2).allowed).toBe(true);
    rateLimitReset('x');
    expect(rateLimitPeek('x', 2, 2).allowed).toBe(true);
  });

  it('pemanggilan berulang pada peta besar tetap cepat (tidak menyapu di tiap permintaan)', () => {
    const now = 1_000;
    for (let i = 0; i < 15_000; i++) rateLimit(`s:${i}`, 5, 600_000, now);
    const t = performance.now();
    for (let i = 0; i < 3_000; i++) rateLimit(`s2:${i}`, 5, 600_000, now);
    expect(performance.now() - t).toBeLessThan(500);
  });
});

describe('clientIp', () => {
  const req = (xff?: string) =>
    new Request('http://x.test', xff === undefined ? {} : { headers: { 'x-forwarded-for': xff } });

  it('mengambil elemen pertama bila berupa IP sah (IPv4 dan IPv6)', () => {
    expect(clientIp(req('203.0.113.7, 10.0.0.1'))).toBe('203.0.113.7');
    expect(clientIp(req('2001:db8::1'))).toBe('2001:db8::1');
  });

  it('menolak teks bebas, terlalu panjang, atau kosong: jatuh ke fallback', () => {
    expect(clientIp(req('<script>alert(1)</script>'))).toBe('unknown');
    expect(clientIp(req('a'.repeat(5_000)))).toBe('unknown');
    expect(clientIp(req(''))).toBe('unknown');
    expect(clientIp(req())).toBe('unknown');
    expect(clientIp(req('bukan-ip'), 'x')).toBe('x');
  });
});
