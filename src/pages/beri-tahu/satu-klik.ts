import type { APIRoute } from 'astro';
import { unsubscribeWaitlist } from '../../features/waitlist';
import { getDb } from '../../server/db';
import { clientIp, rateLimit } from '../../server/rate-limit';

/**
 * Berhenti satu klik (RFC 8058) untuk header `List-Unsubscribe` di email "Beri tahu saya". Penyedia kotak masuk
 * (Gmail, Yahoo, dst.) mengirim POST dari server mereka ke URL ini dengan badan `List-Unsubscribe=One-Click`, tanpa
 * cookie dan tanpa Origin. Token bertanda tangan ada di query dan satu-satunya akibatnya adalah menghapus
 * pendaftaran itu sendiri, jadi tidak perlu pemeriksaan asal di sini (POST lintas situs dari browser yang membawa
 * Origin tetap ditolak oleh `security.checkOrigin` Astro, dan penyerang tetap butuh tokennya).
 *
 * GET (orang yang membuka URL-nya) diarahkan ke halaman konfirmasi biasa, yang menghapus hanya setelah tombol ditekan.
 */
const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'Content-Type': 'text/plain; charset=utf-8',
};

const tokenOf = (url: URL) => (url.searchParams.get('t') ?? '').slice(0, 200);

export const GET: APIRoute = ({ url }) =>
  new Response(null, {
    status: 303,
    headers: {
      ...HEADERS,
      Location: `/beri-tahu/berhenti?t=${encodeURIComponent(tokenOf(url))}`,
    },
  });

export const POST: APIRoute = async ({ request, url }) => {
  if (!rateLimit(`waitlist-stop:${clientIp(request)}`, 20, 15 * 60_000).allowed) {
    return new Response('Terlalu banyak permintaan', { status: 429, headers: HEADERS });
  }
  let body = '';
  try {
    body = (await request.text()).slice(0, 200);
  } catch {
    body = '';
  }
  if (!/(^|&)List-Unsubscribe=One-Click(&|$)/.test(body.trim())) {
    return new Response('Badan permintaan tidak dikenal', { status: 400, headers: HEADERS });
  }
  const result = await unsubscribeWaitlist(getDb(), tokenOf(url));
  if (result === 'invalid')
    return new Response('Tautan tidak sah', { status: 400, headers: HEADERS });
  // "gone" juga sukses: pendaftarannya memang sudah tidak ada.
  return new Response('Berhenti berlangganan berhasil', { status: 200, headers: HEADERS });
};
