import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { todayInJakarta } from '../../lib/format';
import type { Executor } from '../../server/db/codes';
import {
  bookings,
  expenses,
  payments,
  refunds,
  tripSchedules,
  trips,
} from '../../server/db/schema';
import { categoryLabel, kindOf, type ExpenseKind } from '../expenses';
import { finalIncomeTax, getTaxSettings, vatIncluded, type TaxSettings } from './tax';

/**
 * Laporan laba rugi bulanan untuk Owner (`laporan.lihat`, dicek pemanggil). Hanya membaca; semua angka dihitung di
 * server dalam Rupiah bulat dan kalender WIB, dasar uang masuk (bukan nilai booking).
 *
 * Urutan perhitungan (sama di halaman, PDF, Excel, dan CSV):
 *   Pendapatan kotor (uang masuk, termasuk PPN) = pembayaran terverifikasi pada tanggal verifikasinya
 *   - Refund = refund yang sudah ditransfer, pada tanggal transfernya
 *   = Penjualan bersih (termasuk PPN)
 *   - PPN keluaran = bagian PPN dari penjualan bersih (harga sudah termasuk PPN; tarif di features/reports/tax)
 *   = PENDAPATAN BERSIH
 *   - HPP = biaya langsung trip (transportasi, akomodasi, konsumsi, tiket, pemandu, perlengkapan), tanpa PPN masukan
 *   = Laba kotor
 *   - Biaya operasional (pemasaran, kantor, lainnya), tanpa PPN masukan
 *   = Laba usaha
 *   - PPh final (persentase dari pendapatan bersih)
 *   = LABA BERSIH
 * PPN masukan (dari biaya bertanda "termasuk PPN") dikreditkan terhadap PPN keluaran: PPN disetor = keluaran - masukan.
 * Booking "aktif" = Pending Payment, Confirmed, Perlu perhatian, Selesai (bukan draf, kedaluwarsa, batal, refund).
 */
export interface ReportPeriod {
  /** `YYYY-MM`, atau `semua` untuk seluruh waktu. */
  key: string;
  label: string;
  month: string | null;
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTH_NAMES = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
];

export function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

/** Masukan tak valid (atau kosong) jatuh ke bulan berjalan; `semua` = seluruh waktu. */
export function parseReportPeriod(raw: string | null | undefined, now: Date = new Date()) {
  if (raw === 'semua') return { key: 'semua', label: 'Semua waktu', month: null } as ReportPeriod;
  const month = raw && MONTH.test(raw) ? raw : todayInJakarta(now).slice(0, 7);
  return { key: month, label: monthLabel(month), month } as ReportPeriod;
}

/** Pilihan bulan untuk formulir: 12 bulan terakhir (terbaru dulu), ditambah bulan terpilih bila di luar rentang. */
export function periodOptions(selected: ReportPeriod, now: Date = new Date()): ReportPeriod[] {
  const [y, m] = todayInJakarta(now).slice(0, 7).split('-').map(Number) as [number, number];
  const list: ReportPeriod[] = [];
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    const key = d.toISOString().slice(0, 7);
    list.push({ key, label: monthLabel(key), month: key });
  }
  if (selected.month && !list.some((p) => p.key === selected.key)) list.push(selected);
  list.push({ key: 'semua', label: 'Semua waktu', month: null });
  return list;
}

const WIB_MONTH = (col: unknown) => sql`to_char(${col} at time zone 'Asia/Jakarta', 'YYYY-MM')`;
const RECEIVED = ['paid', 'partially_refunded', 'refunded'] as const;
const ACTIVE = ['pending_payment', 'confirmed', 'needs_attention', 'completed'] as const;
const LOST = ['cancelled', 'expired', 'refunded'] as const;

export type TripKind = 'open' | 'private';

/** Angka satu baris laporan (jenis trip atau paket). Semua jumlah dihitung per baris lalu dijumlahkan ke atas. */
export interface Figures {
  /** Uang masuk (termasuk PPN). */
  gross: number;
  refund: number;
  /** PPN keluaran atas penjualan bersih (gross - refund). */
  ppn: number;
  /** PENDAPATAN BERSIH = gross - refund - ppn. */
  revenue: number;
  /** HPP yang dikaitkan ke baris ini (tanpa PPN masukan). */
  hpp: number;
  /** Laba kotor = revenue - hpp. */
  grossProfit: number;
}

export interface TypeFigures extends Figures {
  /** Booking baru dibuat pada periode dan masih aktif. */
  bookings: number;
  seats: number;
  /** Jumlah nilai booking aktif (belum tentu sudah dibayar). */
  bookingValue: number;
  /** Booking dibuat pada periode yang batal, kedaluwarsa, atau direfund. */
  lost: number;
}

export interface TripRank extends Figures {
  /** Kosong untuk Private Trip (tidak punya paket tetap). */
  tripId: string | null;
  title: string;
  type: TripKind;
  bookings: number;
  seats: number;
  bookingValue: number;
}

export interface CostLine {
  key: string;
  label: string;
  kind: ExpenseKind;
  /** Biaya tanpa PPN masukan yang dikreditkan. */
  amount: number;
}

export interface Report {
  period: ReportPeriod;
  tax: TaxSettings;

  // Penjualan
  gross: number;
  grossDp: number;
  grossBalance: number;
  /** Jumlah pembayaran terverifikasi pada periode. */
  paymentCount: number;
  refund: number;
  /** gross - refund (masih termasuk PPN). */
  netSales: number;
  ppnOut: number;
  /** PENDAPATAN BERSIH = netSales - ppnOut. */
  revenue: number;

  // Biaya dan laba
  hpp: number;
  /** HPP yang tidak terkait satu jenis trip. */
  hppGeneral: number;
  hppByCategory: CostLine[];
  grossProfit: number;
  /** Margin laba kotor (%), null bila pendapatan 0. */
  grossMarginPct: number | null;
  opex: number;
  opexByCategory: CostLine[];
  operatingProfit: number;
  pph: number;
  /** LABA BERSIH = operatingProfit - pph. */
  netProfit: number;
  netMarginPct: number | null;

  // Pajak
  ppnIn: number;
  /** PPN yang harus disetor = ppnOut - ppnIn (negatif = lebih bayar). */
  ppnPayable: number;

  expenseCount: number;
  byType: Record<TripKind, TypeFigures>;
  trips: TripRank[];
  totals: { bookings: number; seats: number; lost: number };
}

const emptyFigures = (): Figures => ({
  gross: 0,
  refund: 0,
  ppn: 0,
  revenue: 0,
  hpp: 0,
  grossProfit: 0,
});
const emptyType = (): TypeFigures => ({
  ...emptyFigures(),
  bookings: 0,
  seats: 0,
  bookingValue: 0,
  lost: 0,
});
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : null);

export async function buildReport(db: Executor, period: ReportPeriod): Promise<Report> {
  const month = period.month;
  const tax = await getTaxSettings(db);
  const paidIn = () =>
    and(
      inArray(payments.status, [...RECEIVED]),
      month ? sql`${WIB_MONTH(payments.verifiedAt)} = ${month}` : undefined,
    );
  const refundedIn = and(
    eq(refunds.status, 'processed'),
    month ? sql`${WIB_MONTH(refunds.processedAt)} = ${month}` : undefined,
  );
  const spentIn = and(
    isNull(expenses.voidedAt),
    month ? sql`left(${expenses.spentOn}::text, 7) = ${month}` : undefined,
  );
  const bookedIn = (statuses: readonly (typeof bookings.$inferSelect)['status'][]) =>
    and(
      inArray(bookings.status, [...statuses]),
      month ? sql`${WIB_MONTH(bookings.createdAt)} = ${month}` : undefined,
    );

  const [moneyRows, bookingRows, tripBookingRows, tripMoneyRows, tripRefundRows, expenseRows] =
    await Promise.all([
      db
        .select({
          kind: payments.kind,
          sum: sql<string>`coalesce(sum(${payments.amount}), 0)`,
          n: sql<string>`count(*)`,
        })
        .from(payments)
        .where(paidIn())
        .groupBy(payments.kind),
      db
        .select({
          type: bookings.type,
          status: bookings.status,
          n: sql<string>`count(*)`,
          seats: sql<string>`coalesce(sum(${bookings.seatCount}), 0)`,
          value: sql<string>`coalesce(sum(${bookings.totalAmount}), 0)`,
        })
        .from(bookings)
        .where(bookedIn([...ACTIVE, ...LOST]))
        .groupBy(bookings.type, bookings.status),
      db
        .select({
          tripId: trips.id,
          title: trips.title,
          type: bookings.type,
          n: sql<string>`count(*)`,
          seats: sql<string>`coalesce(sum(${bookings.seatCount}), 0)`,
          value: sql<string>`coalesce(sum(${bookings.totalAmount}), 0)`,
        })
        .from(bookings)
        .leftJoin(tripSchedules, eq(tripSchedules.id, bookings.scheduleId))
        .leftJoin(trips, eq(trips.id, tripSchedules.tripId))
        .where(bookedIn(ACTIVE))
        .groupBy(trips.id, trips.title, bookings.type),
      db
        .select({
          tripId: trips.id,
          title: trips.title,
          type: bookings.type,
          sum: sql<string>`coalesce(sum(${payments.amount}), 0)`,
        })
        .from(payments)
        .innerJoin(bookings, eq(bookings.id, payments.bookingId))
        .leftJoin(tripSchedules, eq(tripSchedules.id, bookings.scheduleId))
        .leftJoin(trips, eq(trips.id, tripSchedules.tripId))
        .where(paidIn())
        .groupBy(trips.id, trips.title, bookings.type),
      db
        .select({
          tripId: trips.id,
          title: trips.title,
          type: bookings.type,
          sum: sql<string>`coalesce(sum(${refunds.amount}), 0)`,
        })
        .from(refunds)
        .innerJoin(payments, eq(payments.id, refunds.paymentId))
        .innerJoin(bookings, eq(bookings.id, payments.bookingId))
        .leftJoin(tripSchedules, eq(tripSchedules.id, bookings.scheduleId))
        .leftJoin(trips, eq(trips.id, tripSchedules.tripId))
        .where(refundedIn)
        .groupBy(trips.id, trips.title, bookings.type),
      db
        .select({
          category: expenses.category,
          includesPpn: expenses.includesPpn,
          tripType: expenses.tripType,
          tripId: expenses.tripId,
          title: trips.title,
          sum: sql<string>`coalesce(sum(${expenses.amount}), 0)`,
          // PPN masukan dibulatkan per catatan biaya (sama dengan yang tampil di daftar Biaya), lalu dijumlahkan.
          vat: sql<string>`coalesce(sum(case when ${expenses.includesPpn} then round(${expenses.amount}::numeric * ${tax.ppnBps} / ${10000 + tax.ppnBps}) else 0 end), 0)`,
          n: sql<string>`count(*)`,
        })
        .from(expenses)
        .leftJoin(trips, eq(trips.id, expenses.tripId))
        .where(spentIn)
        .groupBy(
          expenses.category,
          expenses.includesPpn,
          expenses.tripType,
          expenses.tripId,
          trips.title,
        ),
    ]);

  const n = (v: unknown) => Number(v ?? 0);
  let grossDp = 0;
  let grossBalance = 0;
  let paymentCount = 0;
  for (const r of moneyRows) {
    if (r.kind === 'dp') grossDp += n(r.sum);
    else grossBalance += n(r.sum);
    paymentCount += n(r.n);
  }

  const byType: Record<TripKind, TypeFigures> = { open: emptyType(), private: emptyType() };
  for (const r of bookingRows) {
    const f = byType[r.type];
    if ((LOST as readonly string[]).includes(r.status)) f.lost += n(r.n);
    else {
      f.bookings += n(r.n);
      f.seats += n(r.seats);
      f.bookingValue += n(r.value);
    }
  }

  // Satu baris per paket Open Trip; semua Private Trip digabung jadi satu baris (tidak punya paket tetap).
  const rank = new Map<string, TripRank>();
  const slot = (tripId: string | null, title: string | null, type: TripKind) => {
    const key = type === 'private' ? 'private' : (tripId ?? 'tanpa-paket');
    let row = rank.get(key);
    if (!row) {
      row = {
        ...emptyFigures(),
        tripId: type === 'private' ? null : tripId,
        title: type === 'private' ? 'Private Trip' : (title ?? 'Paket tidak diketahui'),
        type,
        bookings: 0,
        seats: 0,
        bookingValue: 0,
      };
      rank.set(key, row);
    }
    return row;
  };
  for (const r of tripBookingRows) {
    const row = slot(r.tripId, r.title, r.type);
    row.bookings += n(r.n);
    row.seats += n(r.seats);
    row.bookingValue += n(r.value);
  }
  for (const r of tripMoneyRows) slot(r.tripId, r.title, r.type).gross += n(r.sum);
  for (const r of tripRefundRows) slot(r.tripId, r.title, r.type).refund += n(r.sum);

  // Biaya: PPN masukan dipisahkan dari biaya (hanya bila usaha PKP, tarif PPN > 0); sisanya HPP atau operasional.
  let ppnIn = 0;
  let hppGeneral = 0;
  let opex = 0;
  let expenseCount = 0;
  const lines = new Map<string, CostLine>();
  for (const r of expenseRows) {
    const incl = n(r.sum);
    const input = n(r.vat);
    const net = incl - input;
    const kind = kindOf(r.category);
    expenseCount += n(r.n);
    ppnIn += input;
    const line = lines.get(r.category) ?? {
      key: r.category,
      label: categoryLabel(r.category),
      kind,
      amount: 0,
    };
    line.amount += net;
    lines.set(r.category, line);
    if (kind === 'operasional') opex += net;
    else if (r.tripType === 'private') slot(null, null, 'private').hpp += net;
    else if (r.tripType === 'open' && r.tripId) slot(r.tripId, r.title, 'open').hpp += net;
    else hppGeneral += net;
  }

  // PPN dan laba dihitung per baris, lalu dijumlahkan: jenis dan total selalu sama dengan jumlah barisnya.
  for (const row of rank.values()) {
    row.ppn = vatIncluded(row.gross - row.refund, tax.ppnBps);
    row.revenue = row.gross - row.refund - row.ppn;
    row.grossProfit = row.revenue - row.hpp;
    const f = byType[row.type];
    f.gross += row.gross;
    f.refund += row.refund;
    f.ppn += row.ppn;
    f.revenue += row.revenue;
    f.hpp += row.hpp;
    f.grossProfit += row.grossProfit;
  }
  const ranked = [...rank.values()].sort(
    (a, b) =>
      b.bookings - a.bookings ||
      b.seats - a.seats ||
      b.gross - a.gross ||
      a.title.localeCompare(b.title, 'id'),
  );

  const gross = byType.open.gross + byType.private.gross;
  const refund = byType.open.refund + byType.private.refund;
  const ppnOut = byType.open.ppn + byType.private.ppn;
  const revenue = byType.open.revenue + byType.private.revenue;
  const hpp = byType.open.hpp + byType.private.hpp + hppGeneral;
  const grossProfit = revenue - hpp;
  const operatingProfit = grossProfit - opex;
  const pph = finalIncomeTax(revenue, tax.pphFinalBps);
  const netProfit = operatingProfit - pph;
  const byAmount = (a: CostLine, b: CostLine) => b.amount - a.amount;
  const all = [...lines.values()];
  return {
    period,
    tax,
    gross,
    grossDp,
    grossBalance,
    paymentCount,
    refund,
    netSales: gross - refund,
    ppnOut,
    revenue,
    hpp,
    hppGeneral,
    hppByCategory: all.filter((l) => l.kind === 'hpp').sort(byAmount),
    grossProfit,
    grossMarginPct: pct(grossProfit, revenue),
    opex,
    opexByCategory: all.filter((l) => l.kind === 'operasional').sort(byAmount),
    operatingProfit,
    pph,
    netProfit,
    netMarginPct: pct(netProfit, revenue),
    ppnIn,
    ppnPayable: ppnOut - ppnIn,
    expenseCount,
    byType,
    trips: ranked,
    totals: {
      bookings: byType.open.bookings + byType.private.bookings,
      seats: byType.open.seats + byType.private.seats,
      lost: byType.open.lost + byType.private.lost,
    },
  };
}

export interface TrendMonth {
  month: string;
  label: string;
  /** Uang masuk (termasuk PPN), refund ditransfer, biaya dicatat, dan booking baru aktif pada bulan itu. */
  gross: number;
  refund: number;
  expenses: number;
  bookings: number;
}

const TREND_MONTHS = 6;

/** Enam bulan berakhir pada `endMonth` (YYYY-MM), urut dari yang terlama. */
export function trendMonths(endMonth: string): string[] {
  const [y, m] = endMonth.split('-').map(Number) as [number, number];
  return Array.from({ length: TREND_MONTHS }, (_, i) =>
    new Date(Date.UTC(y, m - 1 - (TREND_MONTHS - 1 - i), 1)).toISOString().slice(0, 7),
  );
}

/**
 * Tren bulanan untuk grafik ringkas di Laporan. Definisi angka sama dengan `buildReport` (uang masuk menurut tanggal
 * verifikasi, refund menurut tanggal transfer, booking aktif menurut tanggal dibuat, biaya yang tidak dibatalkan).
 * Periode "semua" memakai bulan berjalan sebagai akhir.
 */
export async function buildTrend(
  db: Executor,
  period: ReportPeriod,
  now: Date = new Date(),
): Promise<TrendMonth[]> {
  const months = trendMonths(period.month ?? todayInJakarta(now).slice(0, 7));
  const first = months[0]!;
  const last = months[months.length - 1]!;
  const inRange = (col: unknown) =>
    and(sql`${WIB_MONTH(col)} >= ${first}`, sql`${WIB_MONTH(col)} <= ${last}`);
  const [pay, ref, book, exp] = await Promise.all([
    db
      .select({
        m: WIB_MONTH(payments.verifiedAt),
        sum: sql<string>`coalesce(sum(${payments.amount}), 0)`,
      })
      .from(payments)
      .where(and(inArray(payments.status, [...RECEIVED]), inRange(payments.verifiedAt)))
      .groupBy(WIB_MONTH(payments.verifiedAt)),
    db
      .select({
        m: WIB_MONTH(refunds.processedAt),
        sum: sql<string>`coalesce(sum(${refunds.amount}), 0)`,
      })
      .from(refunds)
      .where(and(eq(refunds.status, 'processed'), inRange(refunds.processedAt)))
      .groupBy(WIB_MONTH(refunds.processedAt)),
    db
      .select({ m: WIB_MONTH(bookings.createdAt), n: sql<string>`count(*)` })
      .from(bookings)
      .where(and(inArray(bookings.status, [...ACTIVE]), inRange(bookings.createdAt)))
      .groupBy(WIB_MONTH(bookings.createdAt)),
    db
      .select({
        m: sql<string>`left(${expenses.spentOn}::text, 7)`,
        sum: sql<string>`coalesce(sum(${expenses.amount}), 0)`,
      })
      .from(expenses)
      .where(
        and(
          isNull(expenses.voidedAt),
          sql`left(${expenses.spentOn}::text, 7) >= ${first}`,
          sql`left(${expenses.spentOn}::text, 7) <= ${last}`,
        ),
      )
      .groupBy(sql`left(${expenses.spentOn}::text, 7)`),
  ]);
  const pick = (
    rows: { m: unknown; sum?: unknown; n?: unknown }[],
    key: string,
    field: 'sum' | 'n',
  ) => Number(rows.find((r) => r.m === key)?.[field] ?? 0);
  return months.map((month) => ({
    month,
    label: monthLabel(month),
    gross: pick(pay, month, 'sum'),
    refund: pick(ref, month, 'sum'),
    expenses: pick(exp, month, 'sum'),
    bookings: pick(book, month, 'n'),
  }));
}
