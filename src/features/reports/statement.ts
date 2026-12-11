import { formatPercent } from './tax';
import type { Report } from './index';

/**
 * Laporan laba rugi sebagai daftar baris, satu-satunya sumber untuk halaman, PDF, Excel, dan CSV. Tidak ada
 * hitungan baru di sini: setiap angka berasal dari `Report` yang sudah dihitung server.
 */
export type LineLevel = 'item' | 'sub' | 'subtotal' | 'total';

export interface StatementLine {
  label: string;
  /** Pengurang bertanda negatif supaya setiap kolom bisa dijumlahkan ke bawah. */
  amount: number;
  level: LineLevel;
  note?: string;
}

/** Pengurang bertanda negatif; nol tetap 0 (bukan -0) supaya tidak tampil "-0" di berkas ekspor. */
const neg = (n: number) => (n === 0 ? 0 : -n);

export function statementLines(r: Report): StatementLine[] {
  const ppn = r.tax.ppnBps;
  const pph = r.tax.pphFinalBps;
  const lines: StatementLine[] = [
    { label: 'Pendapatan kotor (uang masuk, termasuk PPN)', amount: r.gross, level: 'item' },
    { label: 'DP', amount: r.grossDp, level: 'sub' },
    { label: 'Pelunasan', amount: r.grossBalance, level: 'sub' },
    { label: 'Dikurangi: refund ditransfer', amount: neg(r.refund), level: 'item' },
    { label: 'Penjualan bersih (termasuk PPN)', amount: r.netSales, level: 'subtotal' },
    {
      label:
        ppn > 0 ? `Dikurangi: PPN keluaran (${formatPercent(ppn)})` : 'Dikurangi: PPN keluaran',
      amount: neg(r.ppnOut),
      level: 'item',
      note: ppn > 0 ? undefined : 'Tarif PPN 0%: usaha belum PKP, tidak ada pemisahan PPN',
    },
    { label: 'PENDAPATAN BERSIH', amount: r.revenue, level: 'total' },
    { label: 'Dikurangi: HPP (biaya langsung trip)', amount: neg(r.hpp), level: 'item' },
    ...r.hppByCategory.map((c): StatementLine => ({
      label: c.label,
      amount: neg(c.amount),
      level: 'sub',
    })),
    {
      label: 'LABA KOTOR',
      amount: r.grossProfit,
      level: 'subtotal',
      note:
        r.grossMarginPct === null
          ? undefined
          : `Margin ${r.grossMarginPct}% dari pendapatan bersih`,
    },
    { label: 'Dikurangi: biaya operasional', amount: neg(r.opex), level: 'item' },
    ...r.opexByCategory.map((c): StatementLine => ({
      label: c.label,
      amount: neg(c.amount),
      level: 'sub',
    })),
    {
      label: 'LABA USAHA (sebelum pajak penghasilan)',
      amount: r.operatingProfit,
      level: 'subtotal',
    },
    {
      label:
        pph > 0
          ? `Dikurangi: PPh final (${formatPercent(pph)} dari pendapatan bersih)`
          : 'Dikurangi: PPh final',
      amount: neg(r.pph),
      level: 'item',
      note: pph > 0 ? undefined : 'Tarif 0%: PPh final tidak dihitung',
    },
    {
      label: 'LABA BERSIH',
      amount: r.netProfit,
      level: 'total',
      note:
        r.netMarginPct === null ? undefined : `Margin ${r.netMarginPct}% dari pendapatan bersih`,
    },
  ];
  return lines;
}

/** Ringkasan PPN: yang dipungut dari penjualan, yang sudah dibayar pada biaya, dan selisih yang disetor. */
export function vatLines(r: Report): StatementLine[] {
  return [
    { label: 'PPN keluaran (dari penjualan bersih)', amount: r.ppnOut, level: 'item' },
    {
      label: 'Dikurangi: PPN masukan (dari biaya bertanda termasuk PPN)',
      amount: neg(r.ppnIn),
      level: 'item',
    },
    {
      label: r.ppnPayable >= 0 ? 'PPN yang harus disetor' : 'PPN lebih bayar',
      amount: r.ppnPayable,
      level: 'total',
    },
  ];
}
