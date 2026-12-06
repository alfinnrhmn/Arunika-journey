import type { APIRoute } from 'astro';
import { isSameOriginRequest } from '../../../server/auth/origin';
import { getDb } from '../../../server/db';
import { clientIp, rateLimit } from '../../../server/rate-limit';
import { TURNSTILE_MESSAGE, verifyTurnstile } from '../../../server/turnstile';
import {
  confirmationRows,
  isQuoteError,
  parseRequestInput,
  setConfirmCookie,
  submitQuoteRequest,
} from '../../../features/quotes';

/**
 * Menerima Request a Quote Private Trip (POST JSON dari request.client.ts). Selalu membalas JSON:
 *   200 { ok: true, redirect }          tersimpan; cookie kilas dipasang untuk halaman konfirmasi
 *   422 { ok: false, issues }           isian tidak valid (peta bidang ke pesan; bidang dikenali form)
 *   429 { ok: false, code, message }    terlalu sering (per IP atau per email)
 *   4xx/5xx { ok: false, message }      lainnya
 * Semua keputusan ada di server: nilai klien hanya masukan yang divalidasi ulang. Tidak ada harga di tahap ini.
 */

const BODY_LIMIT = 24 * 1024;
const NO_STORE = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
const json = (status: number, body: Record<string, unknown>, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...NO_STORE, ...extra } });

export const POST: APIRoute = async ({ request, cookies, url }) => {
  // Pemeriksaan asal eksplisit: `checkOrigin` Astro hanya menjaga permintaan berjenis form, sedangkan ini JSON.
  const siteOrigin = new URL(process.env.PUBLIC_SITE_URL ?? url.origin).origin;
  if (!isSameOriginRequest(request, [url.origin, siteOrigin])) {
    return json(403, { ok: false, message: 'Permintaan ditolak.' });
  }

  const ip = clientIp(request);
  const limit = rateLimit(`rq:${ip}`, 5, 15 * 60_000);
  if (!limit.allowed) {
    return json(
      429,
      {
        ok: false,
        code: 'rate_limited',
        message: `Terlalu banyak percobaan. Coba lagi sekitar ${Math.ceil(limit.retryAfter / 60)} menit.`,
      },
      { 'Retry-After': String(limit.retryAfter) },
    );
  }

  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > BODY_LIMIT) {
    return json(413, { ok: false, message: 'Isian terlalu besar.' });
  }
  let body: Record<string, unknown>;
  try {
    const text = await request.text();
    if (text.length > BODY_LIMIT) return json(413, { ok: false, message: 'Isian terlalu besar.' });
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bentuk');
    body = parsed as Record<string, unknown>;
  } catch {
    return json(400, { ok: false, message: 'Isian tidak terbaca.' });
  }

  // Honeypot: kolom tersembunyi yang tidak pernah diisi manusia. Bot dibalas seolah berhasil, tanpa menyimpan
  // apa pun dan tanpa cookie kilas (halaman konfirmasi lalu mengembalikan mereka ke form).
  if (typeof body.website === 'string' && body.website.trim() !== '') {
    return json(200, { ok: true, redirect: '/private-trip/request/konfirmasi' });
  }

  const bot = await verifyTurnstile(body.turnstile, { action: 'request', ip });
  if (!bot.ok)
    return json(422, { ok: false, code: 'turnstile', message: TURNSTILE_MESSAGE[bot.reason] });

  try {
    const input = parseRequestInput(body);
    const saved = await submitQuoteRequest(getDb(), input, { ip });
    setConfirmCookie(cookies, {
      code: saved.code,
      sentAt: saved.createdAt.toISOString(),
      rows: confirmationRows(input),
    });
    return json(200, { ok: true, redirect: '/private-trip/request/konfirmasi' });
  } catch (e) {
    if (isQuoteError(e)) {
      if (e.code === 'invalid_input') return json(422, { ok: false, issues: e.detail.issues });
      return json(429, {
        ok: false,
        code: e.code,
        message:
          'Email ini sudah mengirim beberapa permintaan hari ini. Hubungi kami lewat halaman Kontak bila perlu bantuan.',
      });
    }
    // Galat tak terduga: jangan membocorkan rincian; catat tanpa data pelanggan.
    console.error('[private-trip] gagal menyimpan permintaan:', e instanceof Error ? e.name : e);
    return json(500, { ok: false, message: 'Permintaan belum bisa disimpan. Coba lagi sebentar.' });
  }
};
