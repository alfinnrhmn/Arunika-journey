// Ekspor CSV pendaftar "Beri tahu saya" satu Open Trip (izin `paket.konten`, sama dengan daftar di Ubah Paket; dicek di
// server). Berkas berisi email pelanggan, jadi ekspornya dicatat ke log audit (jumlah baris saja, tanpa email).
import type { APIRoute } from 'astro';
import { and, eq, isNull } from 'drizzle-orm';
import { listWaitlist, WAITLIST_EXPORT_MAX, waitlistCsv } from '../../../../features/waitlist';
import { guard, isUuid } from '../../../../server/auth/guard';
import { writeAudit } from '../../../../server/audit';
import { getDb } from '../../../../server/db';
import { trips } from '../../../../server/db/schema';

export const GET: APIRoute = async ({ locals, params, clientAddress }) => {
  const g = guard(locals, 'paket.konten');
  if ('response' in g) return g.response;

  const id = params.id ?? '';
  const db = getDb();
  const [trip] = isUuid(id)
    ? await db
        .select({ id: trips.id, slug: trips.slug })
        .from(trips)
        .where(and(eq(trips.id, id), eq(trips.type, 'open'), isNull(trips.deletedAt)))
    : [];
  if (!trip) return new Response('Paket tidak ditemukan', { status: 404 });

  const { items, total } = await listWaitlist(db, trip.id, WAITLIST_EXPORT_MAX);
  await writeAudit(db, {
    actorId: g.staff.id,
    action: 'waitlist.exported',
    entity: 'trip',
    entityId: trip.id,
    after: { rows: items.length, truncated: total > items.length },
    ip: clientAddress ?? null,
  });

  const day = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
  return new Response(waitlistCsv(items), {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="beri-tahu-${trip.slug}-${day}.csv"`,
      'Cache-Control': 'no-store',
    },
  });
};
