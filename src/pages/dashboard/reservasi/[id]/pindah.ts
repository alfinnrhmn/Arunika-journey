import type { APIRoute } from 'astro';
import { attempt, moveBooking } from '../../../../features/booking';
import { getDb } from '../../../../server/db';
import { guard, isUuid, seeOther } from '../../../../server/auth/guard';

/**
 * Memindahkan reservasi ke jadwal lain dari paket yang sama (izin `reservasi.kelola`). Domain memutuskan apakah
 * pemindahan sah dan memegang semua aturan kursi, harga, dan batas pelunasan. Hasil lewat redirect 303 dengan kunci
 * tetap: `hasil=dipindah` atau `galat=alasan|pindah|kuota|antrean|refund|status|tidak-ditemukan`.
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
    return back('galat=pindah');
  }
  const text = (k: string, max: number) => {
    const v = form.get(k);
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  };
  const target = text('jadwal', 40);
  if (!isUuid(target)) return back('galat=pindah');

  const result = await attempt(() =>
    moveBooking(getDb(), {
      bookingId: id,
      actorId: g.staff.id,
      targetScheduleId: target,
      reason: text('alasan', 600),
    }),
  );
  if (!result.ok) {
    const KEY: Record<string, string> = {
      reason_required: 'alasan',
      move_invalid: 'pindah',
      schedule_unavailable: 'pindah',
      schedule_not_found: 'pindah',
      quota_insufficient: 'kuota',
      cancel_blocked: 'antrean',
      refund_open: 'refund',
      booking_not_found: 'tidak-ditemukan',
    };
    return back(`galat=${KEY[result.error.code] ?? 'status'}`);
  }
  return back('hasil=dipindah');
};
