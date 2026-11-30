import type { APIRoute } from 'astro';
import { getDb } from '../../../server/db';
import { clientIp, rateLimit } from '../../../server/rate-limit';
import {
  attempt,
  isBookingCode,
  readAccessToken,
  savePrivateParticipants,
} from '../../../features/booking';

/**
 * Pelanggan menyimpan daftar peserta booking Private Trip (POST-Redirect-GET dari form di halaman pesanan).
 * Bidang `nama` dan `catatan` berulang, satu pasang per baris menurut urutan. Jenis peserta dan jumlah baris
 * diputuskan domain (savePrivateParticipants), bukan form. Hasil lewat `?peserta=ok|galat|status`.
 */
const MAX_FIELD = 400;

const go = (location: string) =>
  new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });

export const POST: APIRoute = async ({ params, request, cookies }) => {
  const code = (params.code ?? '').toUpperCase();
  if (!isBookingCode(code)) return go('/cek-status');
  const page = `/pesanan/${code}`;

  const token = readAccessToken(cookies, code);
  if (!token) return go(`/cek-status?kode=${encodeURIComponent(code)}`);

  const limit = rateLimit(`peserta:${clientIp(request)}:${code}`, 20, 10 * 60_000);
  if (!limit.allowed) return go(`${page}?peserta=batas#peserta`);

  let names: string[] = [];
  let notes: string[] = [];
  try {
    const form = await request.formData();
    const text = (v: FormDataEntryValue) => (typeof v === 'string' ? v.slice(0, MAX_FIELD) : '');
    names = form.getAll('nama').map(text);
    notes = form.getAll('catatan').map(text);
  } catch {
    return go(`${page}?peserta=galat#peserta`);
  }

  const result = await attempt(() =>
    savePrivateParticipants(getDb(), {
      code,
      token,
      rows: names.map((fullName, i) => ({ fullName, specialNeeds: notes[i] ?? null })),
    }),
  );
  if (result.ok) return go(`${page}?peserta=ok#peserta`);
  if (result.error.code === 'booking_not_found') {
    return go(`/cek-status?kode=${encodeURIComponent(code)}`);
  }
  return go(
    `${page}?peserta=${result.error.code === 'invalid_state' ? 'status' : 'galat'}#peserta`,
  );
};
