// Pencarian global dashboard (JSON, GET ?q=). Hanya staf yang masuk; tiap kelompok hasil memeriksa izin perannya di
// features/search. Balasan tidak disimpan di cache dan hanya memuat id, kode, dan judul untuk tautan.
import type { APIRoute } from 'astro';
import { normalizeQuery, searchDashboard } from '../../features/search';
import { guard } from '../../server/auth/guard';
import { getDb } from '../../server/db';

export const GET: APIRoute = async ({ url, locals }) => {
  const g = guard(locals, 'ringkasan.lihat');
  if ('response' in g) return g.response;
  const q = normalizeQuery(url.searchParams.get('q'));
  const groups = q ? await searchDashboard(getDb(), g.staff.role, q) : [];
  return new Response(JSON.stringify({ q, groups }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
};
