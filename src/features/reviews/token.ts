import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Tautan ulasan di email undangan: `<id booking>.<HMAC-SHA256>` dengan rahasia server (domain dipisah lewat awalan),
 * jadi tidak perlu kolom token dan tidak bisa ditebak dari kode booking. Masa berlaku dan "sekali pakai" diputuskan
 * di domain (tanggal akhir perjalanan dan satu ulasan per booking), bukan di token.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sign = (id: string, secret: string) =>
  createHmac('sha256', secret).update(`ulasan:${id}`).digest('base64url');

export function reviewToken(bookingId: string, secret: string): string {
  return `${bookingId}.${sign(bookingId, secret)}`;
}

/** Id booking dari token yang tanda tangannya cocok; null untuk token rusak atau palsu. */
export function readReviewToken(token: string, secret: string): string | null {
  if (typeof token !== 'string' || token.length > 200) return null;
  const dot = token.indexOf('.');
  const id = token.slice(0, dot).toLowerCase();
  if (dot < 0 || !UUID.test(id)) return null;
  const given = Buffer.from(token.slice(dot + 1));
  const want = Buffer.from(sign(id, secret));
  return given.length === want.length && timingSafeEqual(given, want) ? id : null;
}

export const reviewPath = (token: string) => `/ulasan?t=${encodeURIComponent(token)}`;
