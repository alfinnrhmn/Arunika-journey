import type { APIRoute } from 'astro';
import {
  attempt,
  recordPayment,
  MANUAL_METHODS,
  type ManualMethod,
} from '../../../../features/booking';
import { getDb } from '../../../../server/db';
import { guard, isUuid, seeOther } from '../../../../server/auth/guard';

/**
 * Mencatat pembayaran yang diterima di luar halaman pelanggan (tunai atau transfer): DP untuk booking menunggu bayar,
 * atau pelunasan untuk booking Confirmed berutang. Izin `pembayaran.verifikasi`. Domain memutuskan nominal yang sah
 * dan menyetujuinya lewat jalur verifikasi yang sama. Hasil lewat redirect 303 dengan kunci tetap:
 * `hasil=dicatat` atau `galat=bayar|antrean|status|tidak-ditemukan`.
 */
export const POST: APIRoute = async ({ params, request, locals }) => {
  const g = guard(locals, 'pembayaran.verifikasi');
  if ('response' in g) return g.response;

  const id = params.id ?? '';
  if (!isUuid(id)) return seeOther('/dashboard/reservasi');
  const back = (query: string) => seeOther(`/dashboard/reservasi/${id}?${query}`);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return back('galat=bayar');
  }
  const text = (k: string, max: number) => {
    const v = form.get(k);
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  };
  const method = text('metode', 20);
  const raw = text('nominal', 20).replace(/[.\s]/g, '');
  if (!(MANUAL_METHODS as readonly string[]).includes(method) || !/^\d{1,12}$/.test(raw)) {
    return back('galat=bayar');
  }

  const result = await attempt(() =>
    recordPayment(getDb(), {
      bookingId: id,
      actorId: g.staff.id,
      method: method as ManualMethod,
      amount: Number(raw),
      note: text('catatan', 300),
    }),
  );
  if (!result.ok) {
    const e = result.error;
    if (e.code === 'booking_not_found') return back('galat=tidak-ditemukan');
    if (e.code === 'payment_invalid') return back('galat=bayar');
    return back(`galat=${/verifikasi/i.test(e.message) ? 'antrean' : 'status'}`);
  }
  return back('hasil=dicatat');
};
