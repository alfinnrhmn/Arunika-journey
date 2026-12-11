// Mencatat satu biaya operasional (Owner, `laporan.lihat`). Nominal, kategori, tanggal, dan cakupan divalidasi di
// server (features/expenses); hasil lewat redirect 303 dengan kunci tetap `hasil=dicatat` atau `galat=<kunci>`.
import type { APIRoute } from 'astro';
import { recordExpense } from '../../../../features/expenses';
import { guard, seeOther } from '../../../../server/auth/guard';
import { getDb } from '../../../../server/db';

export const POST: APIRoute = async ({ request, locals }) => {
  const g = guard(locals, 'laporan.lihat');
  if ('response' in g) return g.response;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return seeOther('/dashboard/laporan/biaya?galat=nominal');
  }
  const text = (k: string, max: number) => {
    const v = form.get(k);
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  };
  const spentOn = text('tanggal', 10);
  const raw = text('nominal', 20).replace(/[.\s]/g, '');
  const month = /^\d{4}-\d{2}-\d{2}$/.test(spentOn) ? spentOn.slice(0, 7) : '';
  const back = (query: string) =>
    seeOther(`/dashboard/laporan/biaya?${month ? `bulan=${month}&` : ''}${query}`);
  if (!/^\d{1,12}$/.test(raw)) return back('galat=nominal');

  const result = await recordExpense(getDb(), {
    actorId: g.staff.id,
    spentOn,
    category: text('kategori', 20),
    description: text('keterangan', 400),
    amount: Number(raw),
    includesPpn: form.get('ppn') === '1',
    scope: text('cakupan', 40) || 'umum',
  });
  return result.ok ? back('hasil=dicatat') : back(`galat=${result.error}`);
};
