import type { APIRoute } from 'astro';
import { attempt, extendBalanceDue } from '../../../../features/booking';
import { getDb } from '../../../../server/db';
import { guard, isUuid, seeOther } from '../../../../server/auth/guard';

/**
 * Memperpanjang batas pelunasan reservasi (izin `reservasi.kelola`). Domain memegang semua aturan tanggal dan status.
 * Hasil lewat redirect 303: `hasil=diperpanjang` atau `galat=alasan|batas|status|tidak-ditemukan`.
 */
export const POST: APIRoute = async ({ params, request, locals }) => {
  const g = guard(locals, 'reservasi.kelola');
  if ('response' in g) return g.response;

  const id = params.id ?? '';
  if (!isUuid(id)) return seeOther('/dashboard/reservasi');
  const back = (query: string) => seeOther(`/dashboard/reservasi/${id}?${query}`);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return back('galat=batas');
  }
  const text = (k: string, max: number) => {
    const v = form.get(k);
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  };

  const result = await attempt(() =>
    extendBalanceDue(getDb(), {
      bookingId: id,
      actorId: g.staff.id,
      dueDate: text('batas', 10),
      reason: text('alasan', 600),
    }),
  );
  if (!result.ok) {
    const KEY: Record<string, string> = {
      reason_required: 'alasan',
      due_invalid: 'batas',
      booking_not_found: 'tidak-ditemukan',
    };
    return back(`galat=${KEY[result.error.code] ?? 'status'}`);
  }
  return back('hasil=diperpanjang');
};
