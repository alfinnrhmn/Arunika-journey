import { describe, expect, it } from 'vitest';
import { inflateRawSync } from 'node:zlib';
import { buildXlsx, sheetsToCsv } from '../../src/server/xlsx';
import { csvCell } from '../../src/features/audit/log';
import {
  exportFilename,
  isExportFormat,
  reportCsv,
  reportPdf,
  reportSheets,
  reportXlsx,
} from '../../src/features/reports/export';
import type { Report } from '../../src/features/reports';
import type { ExpenseRow } from '../../src/features/expenses';

const figures = (over: Partial<Report['byType']['open']> = {}) => ({
  bookings: 0,
  seats: 0,
  bookingValue: 0,
  lost: 0,
  gross: 0,
  refund: 0,
  ppn: 0,
  revenue: 0,
  hpp: 0,
  grossProfit: 0,
  ...over,
});

// Angka konsisten dengan tarif PPN 11% dan PPh final 0,5%:
// kotor 5.000.000 - refund 500.000 = 4.500.000; PPN 445.946; pendapatan bersih 4.054.054; HPP 1.000.000;
// laba kotor 3.054.054; operasional 200.000; laba usaha 2.854.054; PPh 20.270; laba bersih 2.833.784.
const report: Report = {
  period: { key: '2026-12', label: 'Desember 2026', month: '2026-12' },
  tax: { ppnBps: 1100, pphFinalBps: 50 },
  gross: 5_000_000,
  grossDp: 3_000_000,
  grossBalance: 2_000_000,
  paymentCount: 4,
  refund: 500_000,
  netSales: 4_500_000,
  ppnOut: 445_946,
  revenue: 4_054_054,
  hpp: 1_000_000,
  hppGeneral: 0,
  hppByCategory: [{ key: 'transport', label: 'Transportasi', kind: 'hpp', amount: 1_000_000 }],
  grossProfit: 3_054_054,
  grossMarginPct: 75,
  opex: 200_000,
  opexByCategory: [
    { key: 'operasional', label: 'Operasional kantor', kind: 'operasional', amount: 200_000 },
  ],
  operatingProfit: 2_854_054,
  pph: 20_270,
  netProfit: 2_833_784,
  netMarginPct: 70,
  ppnIn: 0,
  ppnPayable: 445_946,
  expenseCount: 2,
  byType: {
    open: figures({
      bookings: 3,
      seats: 6,
      bookingValue: 7_500_000,
      gross: 5_000_000,
      refund: 500_000,
      ppn: 445_946,
      revenue: 4_054_054,
      hpp: 1_000_000,
      grossProfit: 3_054_054,
    }),
    private: figures(),
  },
  trips: [
    {
      tripId: 'x',
      title: '=HYPERLINK("http://jahat")',
      type: 'open',
      bookings: 3,
      seats: 6,
      bookingValue: 7_500_000,
      gross: 5_000_000,
      refund: 500_000,
      ppn: 445_946,
      revenue: 4_054_054,
      hpp: 1_000_000,
      grossProfit: 3_054_054,
    },
  ],
  totals: { bookings: 3, seats: 6, lost: 1 },
};
const costs: ExpenseRow[] = [
  {
    id: 'e1',
    spentOn: '2026-12-10',
    category: 'transport',
    description: '+cmd|calc, "bus"',
    amount: 1_000_000,
    includesPpn: false,
    tripType: 'open',
    tripTitle: 'Bromo',
    createdByName: 'Reza',
  },
];
const now = new Date('2026-12-31T10:00:00+07:00');

/** Membaca daftar berkas dari ZIP (direktori pusat) dan mengembangkan isinya. */
function unzip(bytes: Uint8Array): Map<string, string> {
  const buf = Buffer.from(bytes);
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lh = buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
    const data = buf.subarray(offset + 30 + lh, offset + 30 + lh + csize);
    out.set(name, inflateRawSync(data).toString('utf8'));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

describe('ekspor laporan', () => {
  it('mengenali format yang diizinkan dan menamai berkas dari periode', () => {
    expect(isExportFormat('pdf') && isExportFormat('xlsx') && isExportFormat('csv')).toBe(true);
    expect(isExportFormat('docx')).toBe(false);
    expect(isExportFormat(null)).toBe(false);
    expect(exportFilename(report, 'xlsx')).toBe('Laporan-Arunika-2026-12.xlsx');
  });

  it('XLSX: ZIP sah dengan lembar dan angka yang sama dengan laporan', () => {
    const files = unzip(reportXlsx(report, costs, now));
    expect([...files.keys()].sort()).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
      'xl/worksheets/sheet3.xml',
      'xl/worksheets/sheet4.xml',
    ]);
    const book = files.get('xl/workbook.xml')!;
    for (const name of ['Ringkasan', 'Per jenis trip', 'Per trip', 'Biaya']) {
      expect(book).toContain(`name="${name}"`);
    }
    const summary = files.get('xl/worksheets/sheet1.xml')!;
    for (const label of ['PENDAPATAN BERSIH', 'LABA KOTOR', 'LABA BERSIH', 'PPN keluaran']) {
      expect(summary).toContain(label);
    }
    expect(summary).toContain('<v>4054054</v>'); // pendapatan bersih
    expect(summary).toContain('<v>-500000</v>'); // refund sebagai pengurang
    expect(summary).toContain('<v>-445946</v>'); // PPN keluaran sebagai pengurang
    expect(summary).toContain('<v>-1000000</v>'); // HPP sebagai pengurang
    expect(summary).toContain('<v>2833784</v>'); // laba bersih
    // Teks berbahaya tetap teks (inlineStr), tidak pernah rumus.
    const trips = files.get('xl/worksheets/sheet3.xml')!;
    expect(trips).toContain('t="inlineStr"');
    expect(trips).not.toContain('<f>');
    expect(trips).toContain('=HYPERLINK(&quot;http://jahat&quot;)');
    for (const xml of files.values()) expect(xml).not.toMatch(/[\u0000-\u0008]/);
  });

  it('XLSX: karakter XML dan kendali di teks tidak merusak berkas', () => {
    const files = unzip(
      buildXlsx([{ name: 'A/B:[C]', rows: [['<b>&"x"\u0001', { money: 12.9 }]] }], now),
    );
    const sheet = files.get('xl/worksheets/sheet1.xml')!;
    expect(sheet).toContain('&lt;b&gt;&amp;&quot;x&quot;');
    expect(sheet).toContain('<v>12</v>');
    expect(files.get('xl/workbook.xml')).toContain('name="A B  C"');
  });

  it('CSV: BOM, angka polos, dan sel yang diawali rumus diberi awalan petik', () => {
    const csv = reportCsv(report, costs, now);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('PENDAPATAN BERSIH,4054054');
    expect(csv).toContain('LABA BERSIH,2833784');
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain(`"'+cmd|calc, ""bus"""`);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(sheetsToCsv([{ name: 'x', rows: [['a,b', 5, null]] }], csvCell)).toContain('"a,b",5,');
  });

  it('semua format memuat angka yang sama dengan laporan (tidak ada hitung ulang)', () => {
    const rows = reportSheets(report, costs, now)[0]!.rows.map((r) => JSON.stringify(r));
    const text = rows.join('\n');
    expect(text).toContain('"money":5000000');
    expect(text).toContain('"money":-500000');
    expect(text).toContain('"money":4500000');
    expect(text).toContain('"money":-445946');
    expect(text).toContain('"money":4054054');
    expect(text).toContain('"money":-1000000');
    expect(text).toContain('"money":3054054');
    expect(text).toContain('"money":-200000');
    expect(text).toContain('"money":-20270');
    expect(text).toContain('"money":2833784');
  });

  it('PDF: berkas PDF sah, juga saat tanpa data dan dengan teks beraksen', async () => {
    const pdf = await reportPdf(report, costs, now);
    expect(Buffer.from(pdf.subarray(0, 5)).toString()).toBe('%PDF-');
    expect(pdf.byteLength).toBeGreaterThan(1500);
    const empty: Report = {
      ...report,
      gross: 0,
      refund: 0,
      netSales: 0,
      ppnOut: 0,
      revenue: 0,
      hpp: 0,
      hppByCategory: [],
      grossProfit: 0,
      grossMarginPct: null,
      opex: 0,
      opexByCategory: [],
      operatingProfit: 0,
      pph: 0,
      netProfit: 0,
      netMarginPct: null,
      ppnPayable: 0,
      expenseCount: 0,
      trips: [],
      totals: { bookings: 0, seats: 0, lost: 0 },
      byType: { open: figures(), private: figures() },
    };
    const none = await reportPdf(empty, [{ ...costs[0]!, description: 'Café—“naik” 日本' }], now);
    expect(Buffer.from(none.subarray(0, 5)).toString()).toBe('%PDF-');
    const many = Array.from({ length: 70 }, (_, i) => ({ ...costs[0]!, id: `e${i}` }));
    expect((await reportPdf(report, many, now)).byteLength).toBeGreaterThan(1500);
  });
});
