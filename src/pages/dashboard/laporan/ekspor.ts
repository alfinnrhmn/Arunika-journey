// Ekspor laporan (PDF, Excel .xlsx, CSV). Hanya Owner (`laporan.lihat`, dicek di server). Memakai periode yang sama
// dengan halaman (`?bulan=`) dan hasil hitung yang sama (`buildReport`), jadi angka berkas = angka layar. Setiap
// ekspor dicatat ke log audit (format dan periode saja, bukan isi berkas).
import type { APIRoute } from 'astro';
import { listExpenses } from '../../../features/expenses';
import { buildReport, parseReportPeriod } from '../../../features/reports';
import {
  exportFilename,
  isExportFormat,
  reportCsv,
  reportPdf,
  reportXlsx,
} from '../../../features/reports/export';
import { writeAudit } from '../../../server/audit';
import { guard, seeOther } from '../../../server/auth/guard';
import { getDb } from '../../../server/db';
import { pdfResponse } from '../../../server/pdf/layout';
import { XLSX_MIME } from '../../../server/xlsx';

const FILE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
};

export const GET: APIRoute = async ({ locals, url, clientAddress }) => {
  const g = guard(locals, 'laporan.lihat');
  if ('response' in g) return g.response;

  const format = url.searchParams.get('format');
  const period = parseReportPeriod(url.searchParams.get('bulan'));
  if (!isExportFormat(format)) {
    return seeOther(`/dashboard/laporan?bulan=${period.key}&galat=format`);
  }

  const db = getDb();
  const now = new Date();
  const [report, expenseRows] = await Promise.all([
    buildReport(db, period),
    listExpenses(db, period.month, 5000),
  ]);
  const filename = exportFilename(report, format);

  await writeAudit(db, {
    actorId: g.staff.id,
    action: 'report.exported',
    entity: 'report',
    entityId: `laporan-${period.key}`,
    after: { format, periode: period.key },
    ip: clientAddress ?? null,
  });

  if (format === 'pdf') return pdfResponse(await reportPdf(report, expenseRows, now), filename);
  const disposition = `attachment; filename="${filename}"`;
  if (format === 'xlsx') {
    const bytes = reportXlsx(report, expenseRows, now);
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        ...FILE_HEADERS,
        'Content-Type': XLSX_MIME,
        'Content-Disposition': disposition,
        'Content-Length': String(bytes.byteLength),
      },
    });
  }
  return new Response(reportCsv(report, expenseRows, now), {
    status: 200,
    headers: {
      ...FILE_HEADERS,
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': disposition,
    },
  });
};
