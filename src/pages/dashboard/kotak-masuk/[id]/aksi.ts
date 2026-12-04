import type { APIRoute } from 'astro';
import { safeBack } from '../../../../components/dashboard/lib';
import {
  deleteMessage,
  isContactError,
  setMessageReplied,
  type ContactErrorCode,
} from '../../../../features/contact';
import { guard, isUuid, seeOther } from '../../../../server/auth/guard';
import { getDb } from '../../../../server/db';

/**
 * Aksi Kotak Masuk: `aksi` = dibalas | buka | hapus. Izin `pesan.kelola`; hapus juga diperiksa `pesan.hapus` (Owner) di
 * domain. Pelaku diambil dari sesi. Hasil lewat redirect 303 dengan kunci tetap (`hasil=` / `galat=`).
 */
const ERROR_KEY: Record<ContactErrorCode, string> = {
  message_not_found: 'tidak-ditemukan',
  invalid_state: 'status',
  forbidden: 'izin',
  invalid_input: 'aksi',
  too_many_messages: 'aksi',
};

export const POST: APIRoute = async ({ params, request, locals }) => {
  const g = guard(locals, 'pesan.kelola');
  if ('response' in g) return g.response;

  const id = params.id ?? '';
  if (!isUuid(id)) return seeOther('/dashboard/kotak-masuk?galat=tidak-ditemukan');

  let form: FormData | null = null;
  try {
    form = await request.formData();
  } catch {
    form = null;
  }
  const field = (name: string, max: number) => String(form?.get(name) ?? '').slice(0, max);
  const back = safeBack(field('balik', 300) || null, '/dashboard/kotak-masuk');
  const detail = (query: string) =>
    seeOther(`/dashboard/kotak-masuk/${id}?${query}&balik=${encodeURIComponent(back)}`);
  const list = (query: string) => seeOther(`${back}${back.includes('?') ? '&' : '?'}${query}`);

  const db = getDb();
  try {
    switch (field('aksi', 12)) {
      case 'dibalas':
        await setMessageReplied(db, { id, actorId: g.staff.id, replied: true });
        // Kembali ke daftar: pesan berikutnya di antrean langsung terlihat.
        return list('hasil=dibalas');
      case 'buka':
        await setMessageReplied(db, { id, actorId: g.staff.id, replied: false });
        return detail('hasil=dibuka');
      case 'hapus':
        await deleteMessage(db, { id, actorId: g.staff.id, role: g.staff.role });
        return list('hasil=dihapus');
      default:
        return detail('galat=aksi');
    }
  } catch (e) {
    if (!isContactError(e)) throw e;
    if (e.code === 'message_not_found') return list('galat=tidak-ditemukan');
    return detail(`galat=${ERROR_KEY[e.code]}`);
  }
};
