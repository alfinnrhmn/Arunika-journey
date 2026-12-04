import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Tautan berhenti "Beri tahu saya" di email pemberitahuan: `<id pendaftar>.<HMAC-SHA256>` dengan kunci rahasia server
 * (dipisah domainnya lewat awalan), jadi tidak perlu kolom token di database dan tidak bisa ditebak dari id saja.
 * Tautan tidak kedaluwarsa: satu-satunya akibatnya adalah menghapus pendaftaran itu sendiri. Mengganti rahasia server
 * membatalkan tautan lama (pelanggan tetap bisa minta dihapus lewat tim).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sign = (id: string, secret: string) =>
  createHmac('sha256', secret).update(`waitlist-berhenti:${id}`).digest('base64url');

export function unsubscribeToken(id: string, secret: string): string {
  return `${id}.${sign(id, secret)}`;
}

/** Id pendaftar dari token yang tanda tangannya cocok; null untuk token rusak atau palsu. */
export function readUnsubscribeToken(token: string, secret: string): string | null {
  if (typeof token !== 'string' || token.length > 200) return null;
  const dot = token.indexOf('.');
  const id = token.slice(0, dot).toLowerCase();
  if (dot < 0 || !UUID.test(id)) return null;
  const given = Buffer.from(token.slice(dot + 1));
  const want = Buffer.from(sign(id, secret));
  return given.length === want.length && timingSafeEqual(given, want) ? id : null;
}

/** Rahasia server untuk tautan berhenti (sama dengan rahasia sesi); gagal keras bila belum diatur. */
export function unsubscribeSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('BETTER_AUTH_SECRET belum diatur atau terlalu pendek (minimal 32 karakter)');
  }
  return secret;
}

export const unsubscribePath = (token: string) =>
  `/beri-tahu/berhenti?t=${encodeURIComponent(token)}`;
