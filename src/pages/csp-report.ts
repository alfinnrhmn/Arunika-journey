import type { APIRoute } from 'astro';
import { parseCspReport } from '../server/csp';
import { clientIp, rateLimit } from '../server/rate-limit';

export const prerender = false;

const MAX_BYTES = 8 * 1024;

/**
 * Penerima laporan pelanggaran CSP dari peramban. Sengaja sempit: tanpa sesi, ukuran dibatasi, dibatasi laju per IP,
 * dan hanya ringkasan (arahan, asal yang diblokir, halaman tanpa query/token) yang dicatat ke log; tidak disimpan.
 */
export const POST: APIRoute = async ({ request }) => {
  if (!rateLimit(`csp:${clientIp(request)}`, 60, 60_000).allowed) {
    return new Response(null, { status: 429 });
  }
  const len = Number(request.headers.get('content-length') ?? 0);
  if (len > MAX_BYTES) return new Response(null, { status: 413 });
  let body: unknown = null;
  try {
    const text = (await request.text()).slice(0, MAX_BYTES);
    body = JSON.parse(text);
  } catch {
    return new Response(null, { status: 204 });
  }
  for (const s of parseCspReport(body)) {
    console.warn(`[csp] ${s.directive} diblokir=${s.blocked || '-'} halaman=${s.page || '-'}`);
  }
  return new Response(null, { status: 204 });
};
