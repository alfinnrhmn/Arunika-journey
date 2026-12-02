// Ekspor CSV Log Audit (hanya Owner, `audit.lihat`, dicek di server). Memakai filter yang sama dengan halaman
// (query string), paling banyak EXPORT_MAX baris terbaru. Ekspor itu sendiri dicatat ke log audit (tanpa isi berkas).
import type { APIRoute } from 'astro';
import {
  auditCsv,
  EXPORT_MAX,
  listAuditForExport,
  parseAuditFilter,
} from '../../../features/audit/log';
import { guard } from '../../../server/auth/guard';
import { writeAudit } from '../../../server/audit';
import { getDb } from '../../../server/db';

export const GET: APIRoute = async ({ locals, url, clientAddress }) => {
  const g = guard(locals, 'audit.lihat');
  if ('response' in g) return g.response;

  const db = getDb();
  const filter = parseAuditFilter(url.searchParams);
  const { items, truncated } = await listAuditForExport(db, filter);

  await writeAudit(db, {
    actorId: g.staff.id,
    action: 'audit.exported',
    entity: 'audit',
    entityId: 'log-audit',
    // Hanya filter yang dipakai yang dicatat, supaya ringkasan di log tidak penuh "kosong".
    after: {
      rows: items.length,
      truncated,
      ...(filter.actor && { aktor: filter.actor }),
      ...(filter.action && { aksi: filter.action }),
      ...(filter.entity && { entitas: filter.entity }),
      ...(filter.from && { dari: filter.from }),
      ...(filter.to && { sampai: filter.to }),
    },
    ip: clientAddress ?? null,
  });

  const day = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
  return new Response(auditCsv(items), {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="log-audit-${day}.csv"`,
      'Cache-Control': 'no-store',
      'X-Row-Limit': String(EXPORT_MAX),
    },
  });
};
