import type { APIRoute } from 'astro';
import { isSameOriginRequest } from '../../../server/auth/origin';
import { getDb } from '../../../server/db';
import { clientIp, rateLimit } from '../../../server/rate-limit';
import { turnstileFormError } from '../../../server/turnstile';
import { joinWaitlist, WaitlistError } from '../../../features/waitlist';

/**
 * Formulir "Beri tahu saya" di halaman trip (form HTML biasa, bekerja tanpa JavaScript). POST-Redirect-GET ke halaman trip
 * dengan kunci tetap `?beri-tahu=ok|email|setuju|batas|buka|verifikasi` (teks dipetakan di halaman, nilai lain diabaikan). Keputusan
 * ada di domain (features/waitlist); rute ini memeriksa asal, membatasi laju per IP, dan menangkis bot lewat honeypot.
 */
const SLUG = /^[a-z0-9][a-z0-9-]{0,119}$/;

export const POST: APIRoute = async ({ params, request, url }) => {
  const slug = params.slug ?? '';
  if (!SLUG.test(slug)) return new Response(null, { status: 303, headers: { Location: '/trips' } });
  const back = (key: string) =>
    new Response(null, {
      status: 303,
      headers: { Location: `/trips/${slug}?beri-tahu=${key}#pesan`, 'Cache-Control': 'no-store' },
    });

  const siteOrigin = new URL(process.env.PUBLIC_SITE_URL ?? url.origin).origin;
  if (!isSameOriginRequest(request, [url.origin, siteOrigin])) {
    return new Response('Permintaan ditolak', { status: 403 });
  }
  if (!rateLimit(`waitlist:${clientIp(request)}`, 5, 15 * 60_000).allowed) return back('batas');

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return back('email');
  }
  const value = (k: string, max: number) => {
    const v = form.get(k);
    return typeof v === 'string' ? v.slice(0, max) : '';
  };
  // Honeypot: manusia tidak melihat bidang ini. Bot yang mengisinya mendapat jawaban yang sama dengan sukses.
  if (value('website', 200).trim()) return back('ok');
  if (await turnstileFormError(form, 'beri-tahu', clientIp(request))) return back('verifikasi');

  try {
    await joinWaitlist(getDb(), {
      slug,
      email: value('email', 300),
      consent: value('setuju', 10) === 'ya',
    });
  } catch (e) {
    if (!(e instanceof WaitlistError)) throw e;
    const KEY: Record<string, string> = {
      email_invalid: 'email',
      consent_required: 'setuju',
      too_many: 'batas',
      schedule_open: 'buka',
    };
    if (e.code === 'trip_not_found') {
      return new Response(null, { status: 303, headers: { Location: '/trips' } });
    }
    return back(KEY[e.code] ?? 'email');
  }
  return back('ok');
};
