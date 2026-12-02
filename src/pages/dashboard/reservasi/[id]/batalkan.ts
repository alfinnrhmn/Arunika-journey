import type { APIRoute } from 'astro';
import { attempt, cancelBooking } from '../../../../features/booking';
import { getDb } from '../../../../server/db';
import { guard, isUuid, seeOther } from '../../../../server/auth/guard';

/**
 * Membatalkan reservasi (izin `reservasi.kelola`). Alasan wajib (internal, tidak dikirim ke pelanggan). Nominal refund
 * boleh dikosongkan agar server memakai kebijakan batal; bila diisi, server memvalidasinya terhadap yang sudah dibayar.
 * Refund yang timbul menunggu persetujuan Owner. Hasil lewat redirect 303 dengan kunci tetap: `hasil=dibatalkan` atau
 * `galat=alasan|nominal|verifikasi|status|tidak-ditemukan|konfirmasi`.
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
    return back('galat=alasan');
  }
  const text = (k: string, max: number) => {
    const v = form.get(k);
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  };
  if (text('konfirmasi', 4) !== 'ya') return back('galat=konfirmasi');

  // Nominal: kosong = ikuti kebijakan; selain angka bulat nol atau lebih ditolak (bukan dibulatkan diam-diam).
  const raw = text('nominal', 20).replace(/[.\s]/g, '');
  let refundAmount: number | undefined;
  if (raw !== '') {
    if (!/^\d{1,12}$/.test(raw)) return back('galat=nominal');
    refundAmount = Number(raw);
  }

  const result = await attempt(() =>
    cancelBooking(getDb(), {
      bookingId: id,
      actorId: g.staff.id,
      reason: text('alasan', 600),
      refundAmount,
    }),
  );
  if (!result.ok) {
    const KEY: Record<string, string> = {
      reason_required: 'alasan',
      refund_invalid: 'nominal',
      cancel_blocked: 'verifikasi',
      booking_not_found: 'tidak-ditemukan',
    };
    return back(`galat=${KEY[result.error.code] ?? 'status'}`);
  }
  return back('hasil=dibatalkan');
};
