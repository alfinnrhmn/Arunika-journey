import type { APIRoute } from 'astro';
import { attempt, resendBookingEmail } from '../../../../features/booking';
import { getDb } from '../../../../server/db';
import { guard, isUuid, seeOther } from '../../../../server/auth/guard';

/**
 * Kirim ulang email konfirmasi atau tagihan ke alamat email pemesan yang tersimpan sekarang (izin `reservasi.kelola`).
 * Jenis email diputuskan domain dari status booking; form tidak membawa pilihan apa pun. Hasil lewat redirect 303 dengan
 * kunci tetap: `hasil=kirim-konfirmasi|kirim-tagihan` atau `galat=kirim-jeda|status|tidak-ditemukan`.
 */
export const POST: APIRoute = async ({ params, locals }) => {
  const g = guard(locals, 'reservasi.kelola');
  if ('response' in g) return g.response;

  const id = params.id ?? '';
  if (!isUuid(id)) return seeOther('/dashboard/reservasi');
  const back = (query: string) => seeOther(`/dashboard/reservasi/${id}?${query}`);

  const result = await attempt(() =>
    resendBookingEmail(getDb(), { bookingId: id, actorId: g.staff.id }),
  );
  if (!result.ok) {
    const KEY: Record<string, string> = {
      resend_too_soon: 'kirim-jeda',
      booking_not_found: 'tidak-ditemukan',
    };
    return back(`galat=${KEY[result.error.code] ?? 'status'}`);
  }
  return back(`hasil=kirim-${result.value.kind}`);
};
