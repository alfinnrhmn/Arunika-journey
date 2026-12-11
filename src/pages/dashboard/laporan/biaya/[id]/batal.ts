// Membatalkan catatan biaya (Owner, `laporan.lihat`): biaya tidak dihitung lagi di laporan, jejaknya tetap ada di log
// audit. Hasil lewat redirect 303: `hasil=dibatalkan` atau `galat=tidak-ditemukan`.
import type { APIRoute } from 'astro';
import { voidExpense } from '../../../../../features/expenses';
import { guard, seeOther } from '../../../../../server/auth/guard';
import { getDb } from '../../../../../server/db';

export const POST: APIRoute = async ({ params, locals, request }) => {
  const g = guard(locals, 'laporan.lihat');
  if ('response' in g) return g.response;

  let month = '';
  try {
    const v = (await request.formData()).get('bulan');
    if (typeof v === 'string' && /^(\d{4}-(0[1-9]|1[0-2])|semua)$/.test(v)) month = v;
  } catch {
    /* tanpa bulan: kembali ke bulan berjalan */
  }
  const back = (query: string) =>
    seeOther(`/dashboard/laporan/biaya?${month ? `bulan=${month}&` : ''}${query}`);
  const result = await voidExpense(getDb(), { id: params.id ?? '', actorId: g.staff.id });
  return result.ok ? back('hasil=dibatalkan') : back('galat=tidak-ditemukan');
};
