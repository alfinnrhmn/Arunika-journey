import { BUSINESS } from '../../content/business';
import { formatDateShort, formatRupiah } from '../../lib/format';
import { PdfBuilder } from '../../server/pdf/layout';
import { buildXlsx, sheetsToCsv, type Cell, type Sheet } from '../../server/xlsx';
import { csvCell, wibStamp } from '../audit/log';
import { categoryLabel, KIND_LABEL, kindOf, type ExpenseRow } from '../expenses';
import { wibStamp as pdfStamp } from '../pdf/common';
import type { Figures, Report } from './index';
import { statementLines, vatLines, type StatementLine } from './statement';
import { formatPercent, vatIncluded } from './tax';

/**
 * Ekspor laporan (PDF, Excel .xlsx, CSV). Semua angka berasal dari `Report` yang sudah dihitung server dan disusun
 * oleh `statementLines`; berkas ekspor TIDAK menghitung ulang apa pun, jadi angkanya selalu sama dengan halaman.
 */
export const EXPORT_FORMATS = ['pdf', 'xlsx', 'csv'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export const isExportFormat = (v: string | null): v is ExportFormat =>
  (EXPORT_FORMATS as readonly string[]).includes(v ?? '');

export const exportFilename = (report: Report, format: ExportFormat) =>
  `Laporan-Arunika-${report.period.key}.${format}`;

/** Definisi yang sama dengan yang tampil di halaman, supaya berkas bisa dibaca tanpa penjelasan lisan. */
export function reportNotes(report: Report): string[] {
  const ppn = report.tax.ppnBps;
  const pph = report.tax.pphFinalBps;
  return [
    'Pendapatan kotor = uang yang sudah diterima: pembayaran terverifikasi (DP dan pelunasan) pada tanggal verifikasinya, termasuk PPN. Pembayaran yang kemudian direfund tetap dihitung di sini.',
    'Refund = pengembalian dana yang sudah ditransfer, pada tanggal transfernya.',
    ppn > 0
      ? `PPN keluaran = bagian PPN dari penjualan bersih. Harga jual sudah termasuk PPN, jadi PPN = penjualan bersih x ${formatPercent(ppn)} / (100% + ${formatPercent(ppn)}).`
      : 'Tarif PPN diatur 0% (usaha belum PKP), sehingga penjualan tidak dipisah dari PPN dan PPN pada biaya tidak dikreditkan.',
    'Pendapatan bersih = penjualan bersih dikurangi PPN keluaran.',
    'HPP (harga pokok penjualan) = biaya langsung untuk menjalankan trip: transportasi, akomodasi, konsumsi, tiket masuk, pemandu, dan perlengkapan. Biaya operasional = pemasaran, operasional kantor, dan lainnya. Biaya yang dibatalkan tidak dihitung.',
    ppn > 0
      ? 'Biaya yang ditandai "termasuk PPN" dipecah: PPN masukan dikreditkan terhadap PPN keluaran (PPN disetor = keluaran dikurangi masukan), sisanya menjadi biaya.'
      : 'PPN masukan tidak dikreditkan karena tarif PPN 0%; seluruh nominal biaya dihitung sebagai biaya.',
    'Laba kotor = pendapatan bersih dikurangi HPP. Laba usaha = laba kotor dikurangi biaya operasional.',
    pph > 0
      ? `PPh final = ${formatPercent(pph)} dari pendapatan bersih (tidak dihitung bila pendapatan nol atau negatif). Laba bersih = laba usaha dikurangi PPh final.`
      : 'PPh final diatur 0% (tidak dihitung). Laba bersih = laba usaha.',
    'Tarif PPN dan PPh adalah asumsi yang diatur Owner di Pengaturan (tab Pajak) dan sebaiknya dikonfirmasi ke konsultan pajak. Laporan ini bukan pengganti SPT atau pembukuan resmi.',
    'Booking = reservasi yang dibuat pada periode dan masih aktif (Pending Payment, Confirmed, Perlu perhatian, Selesai). Private Trip digabung menjadi satu baris karena tidak punya paket tetap.',
    'Uang masuk per trip bisa berasal dari booking bulan sebelumnya (mis. pelunasan), sehingga tidak selalu sebanding dengan nilai booking pada bulan yang sama.',
  ];
}

const t = (text: string, o: { bold?: boolean; head?: boolean } = {}): Cell => ({ text, ...o });
const rp = (money: number, bold = false): Cell => ({ money, bold });
const head = (...labels: string[]): Cell[] => labels.map((l) => t(l, { head: true }));

const scopeLabel = (e: ExpenseRow) =>
  e.tripType === 'private'
    ? 'Private Trip'
    : e.tripType === 'open'
      ? (e.tripTitle ?? 'Open Trip')
      : 'Umum';

const lineCells = (l: StatementLine): Cell[] => {
  const bold = l.level === 'total' || l.level === 'subtotal';
  const label = l.level === 'sub' ? `   ${l.label}` : l.label;
  return [t(label, { bold }), rp(l.amount, bold), l.note ?? null];
};

/** Lembar-lembar yang dipakai XLSX dan CSV. */
export function reportSheets(report: Report, expenseRows: ExpenseRow[], now: Date): Sheet[] {
  const { byType, totals, tax } = report;
  const summary: Cell[][] = [
    [t(`Laporan laba rugi ${BUSINESS.brand}`, { bold: true })],
    ['Periode', report.period.label],
    ['Dibuat (WIB)', wibStamp(now)],
    ['Tarif PPN', formatPercent(tax.ppnBps)],
    ['Tarif PPh final', formatPercent(tax.pphFinalBps)],
    [],
    head('Laporan laba rugi', 'Nominal (Rp)', 'Keterangan'),
    ...statementLines(report).map(lineCells),
    [],
    head('PPN', 'Nominal (Rp)', 'Keterangan'),
    ...vatLines(report).map(lineCells),
    [],
    head('Booking', 'Jumlah'),
    ['Booking baru (aktif)', totals.bookings],
    ['Peserta', totals.seats],
    ['Booking batal atau kedaluwarsa', totals.lost],
    ['Pembayaran terverifikasi', report.paymentCount],
    [],
    [t('Cara menghitung', { head: true })],
    ...reportNotes(report).map((n): Cell[] => [n]),
  ];

  const figureCells = (f: Figures): Cell[] => [
    rp(f.gross),
    rp(-f.refund),
    rp(-f.ppn),
    rp(f.revenue, true),
    rp(-f.hpp),
    rp(f.grossProfit, true),
  ];
  const typeRow = (label: string, f: (typeof byType)['open']): Cell[] => [
    label,
    f.bookings,
    f.seats,
    rp(f.bookingValue),
    ...figureCells(f),
  ];
  const general: Cell[] = [
    'HPP umum (tidak terkait jenis trip)',
    null,
    null,
    null,
    rp(0),
    rp(0),
    rp(0),
    rp(0),
    rp(-report.hppGeneral),
    rp(-report.hppGeneral, true),
  ];
  const perType: Cell[][] = [
    head(
      'Jenis',
      'Booking',
      'Peserta',
      'Nilai booking',
      'Uang masuk',
      'Refund',
      'PPN keluaran',
      'Pendapatan bersih',
      'HPP',
      'Laba kotor',
    ),
    typeRow('Open Trip', byType.open),
    typeRow('Private Trip', byType.private),
    general,
    [
      t('Total', { bold: true }),
      totals.bookings,
      totals.seats,
      rp(byType.open.bookingValue + byType.private.bookingValue, true),
      rp(report.gross, true),
      rp(-report.refund, true),
      rp(-report.ppnOut, true),
      rp(report.revenue, true),
      rp(-report.hpp, true),
      rp(report.grossProfit, true),
    ],
  ];

  const perTrip: Cell[][] = [
    head(
      '#',
      'Trip',
      'Jenis',
      'Booking',
      'Peserta',
      'Nilai booking',
      'Uang masuk',
      'Refund',
      'PPN keluaran',
      'Pendapatan bersih',
      'HPP',
      'Laba kotor',
    ),
    ...report.trips.map((r, i): Cell[] => [
      i + 1,
      r.title,
      r.type === 'open' ? 'Open Trip' : 'Private Trip',
      r.bookings,
      r.seats,
      rp(r.bookingValue),
      ...figureCells(r),
    ]),
  ];

  const costs: Cell[][] = [
    head(
      'Tanggal',
      'Kategori',
      'Jenis',
      'Keterangan',
      'Untuk',
      'Nominal (Rp)',
      'Termasuk PPN',
      'PPN masukan',
      'Biaya tanpa PPN',
      'Dicatat oleh',
    ),
    ...expenseRows.map((e): Cell[] => {
      const input = e.includesPpn ? vatIncluded(e.amount, tax.ppnBps) : 0;
      return [
        formatDateShort(e.spentOn),
        categoryLabel(e.category),
        KIND_LABEL[kindOf(e.category)],
        e.description,
        scopeLabel(e),
        rp(e.amount),
        e.includesPpn ? 'Ya' : 'Tidak',
        rp(input),
        rp(e.amount - input),
        e.createdByName ?? '-',
      ];
    }),
  ];

  return [
    { name: 'Ringkasan', widths: [52, 20, 44], rows: summary },
    { name: 'Per jenis trip', widths: [36, 10, 10, 16, 16, 16, 16, 18, 16, 16], rows: perType },
    { name: 'Per trip', widths: [5, 36, 14, 10, 10, 16, 16, 16, 16, 18, 16, 16], rows: perTrip },
    { name: 'Biaya', widths: [14, 26, 14, 40, 26, 16, 14, 16, 16, 20], rows: costs },
  ];
}

export function reportXlsx(report: Report, expenseRows: ExpenseRow[], now = new Date()) {
  return buildXlsx(reportSheets(report, expenseRows, now), now);
}

export function reportCsv(report: Report, expenseRows: ExpenseRow[], now = new Date()) {
  return sheetsToCsv(reportSheets(report, expenseRows, now), csvCell);
}

const PDF_COSTS_MAX = 40;
const PDF_TRIPS_MAX = 15;
const signed = (n: number) => (n < 0 ? `-${formatRupiah(-n)}` : formatRupiah(n));
const pdfRow = (l: StatementLine) => ({
  cells: [l.level === 'sub' ? `   ${l.label}` : l.label, signed(l.amount)],
  strong: l.level === 'total' || l.level === 'subtotal',
});

export async function reportPdf(
  report: Report,
  expenseRows: ExpenseRow[],
  now: Date = new Date(),
): Promise<Uint8Array> {
  const { byType, totals } = report;
  const pdf = await PdfBuilder.create({
    title: `Laporan ${report.period.label}`,
    subject: `Laporan laba rugi ${report.period.label}`,
    footer: `Laporan ${report.period.label} · ${BUSINESS.brand}. Rahasia, hanya untuk Owner. Dibuat otomatis.`,
    now,
  });
  pdf.masthead('Laporan Laba Rugi', `Periode ${report.period.label} · dibuat ${pdfStamp(now)}`);

  pdf.callout(
    'Laba bersih',
    signed(report.netProfit),
    `Pendapatan bersih ${formatRupiah(report.revenue)} (uang masuk ${formatRupiah(report.gross)} dikurangi refund dan PPN), dikurangi HPP, biaya operasional, dan PPh final.`,
    report.netProfit >= 0 ? 'ok' : 'default',
  );
  if (report.expenseCount === 0) {
    pdf.text(
      'Perhatian: belum ada biaya yang dicatat pada periode ini, jadi HPP dan laba di atas belum memperhitungkan biaya.',
      { size: 9, after: 2 },
    );
  }

  pdf.section('Laporan laba rugi');
  pdf.table(
    [
      { label: 'Komponen', weight: 5 },
      { label: 'Nominal', weight: 2.4, align: 'right' },
    ],
    statementLines(report).map(pdfRow),
  );
  pdf.space(8);
  pdf.table(
    [
      { label: 'PPN', weight: 5 },
      { label: 'Nominal', weight: 2.4, align: 'right' },
    ],
    vatLines(report).map(pdfRow),
  );

  pdf.section('Per jenis trip');
  const typeCells = (label: string, f: (typeof byType)['open']) => [
    label,
    String(f.bookings),
    formatRupiah(f.gross),
    signed(-f.refund - f.ppn),
    signed(-f.hpp),
    signed(f.grossProfit),
  ];
  pdf.table(
    [
      { label: 'Jenis', weight: 2 },
      { label: 'Booking', weight: 1.5, align: 'right' },
      { label: 'Uang masuk', weight: 2, align: 'right' },
      { label: 'Refund+PPN', weight: 2, align: 'right' },
      { label: 'HPP', weight: 1.8, align: 'right' },
      { label: 'Laba kotor', weight: 2, align: 'right' },
    ],
    [
      { cells: typeCells('Open Trip', byType.open) },
      { cells: typeCells('Private Trip', byType.private) },
      { cells: ['HPP umum', '', '', '', signed(-report.hppGeneral), signed(-report.hppGeneral)] },
      {
        cells: [
          'Total',
          String(totals.bookings),
          formatRupiah(report.gross),
          signed(-report.refund - report.ppnOut),
          signed(-report.hpp),
          signed(report.grossProfit),
        ],
        strong: true,
      },
    ],
    { size: 8.5 },
  );
  const open = byType.open.bookings;
  const priv = byType.private.bookings;
  pdf.text(
    totals.bookings === 0
      ? 'Belum ada booking baru pada periode ini.'
      : open === priv
        ? `Jumlah booking Open Trip dan Private Trip sama (${open}).`
        : `Jenis yang paling sering di-booking: ${open > priv ? 'Open Trip' : 'Private Trip'} (${Math.round((Math.max(open, priv) / totals.bookings) * 100)}% dari ${totals.bookings} booking).`,
    { size: 8.5, after: 0 },
  );

  pdf.section('Trip paling sering di-booking');
  if (report.trips.length === 0) pdf.text('Belum ada booking pada periode ini.', { size: 9.5 });
  else {
    pdf.table(
      [
        { label: 'No', weight: 0.6 },
        { label: 'Trip', weight: 3.6 },
        { label: 'Booking', weight: 1.3, align: 'right' },
        { label: 'Peserta', weight: 1.3, align: 'right' },
        { label: 'Pendapatan bersih', weight: 2.4, align: 'right' },
        { label: 'Laba kotor', weight: 2.2, align: 'right' },
      ],
      report.trips.slice(0, PDF_TRIPS_MAX).map((r, i) => ({
        cells: [
          String(i + 1),
          r.type === 'private' ? 'Private Trip' : r.title,
          String(r.bookings),
          String(r.seats),
          signed(r.revenue),
          signed(r.grossProfit),
        ],
      })),
      { size: 8.5 },
    );
    if (report.trips.length > PDF_TRIPS_MAX) {
      pdf.text(
        `Dan ${report.trips.length - PDF_TRIPS_MAX} trip lainnya (lihat ekspor spreadsheet).`,
        { size: 8.5 },
      );
    }
  }

  pdf.section('Biaya');
  if (expenseRows.length === 0) {
    pdf.text('Belum ada biaya dicatat pada periode ini.', { size: 9.5 });
  } else {
    pdf.table(
      [
        { label: 'Tanggal', weight: 2.4 },
        { label: 'Keterangan', weight: 4 },
        { label: 'Untuk', weight: 2 },
        { label: 'Nominal', weight: 2, align: 'right' },
      ],
      expenseRows.slice(0, PDF_COSTS_MAX).map((e) => ({
        cells: [
          formatDateShort(e.spentOn),
          `${KIND_LABEL[kindOf(e.category)]} · ${categoryLabel(e.category)}: ${e.description}${e.includesPpn ? ' (termasuk PPN)' : ''}`,
          scopeLabel(e),
          formatRupiah(e.amount),
        ],
      })),
      { size: 8.5 },
    );
    if (expenseRows.length > PDF_COSTS_MAX) {
      pdf.text(
        `Dan ${expenseRows.length - PDF_COSTS_MAX} catatan biaya lainnya (lihat ekspor spreadsheet).`,
        { size: 8.5 },
      );
    }
  }

  pdf.section('Cara menghitung');
  for (const note of reportNotes(report)) pdf.text(note, { size: 8.5, after: 3 });
  return pdf.finish();
}
