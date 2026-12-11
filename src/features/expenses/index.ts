import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { expenses, trips, users } from '../../server/db/schema';

type Db = ReturnType<typeof getDb>;

/**
 * Biaya operasional untuk laporan pendapatan bersih. Hanya Owner (`laporan.lihat`, dicek pemanggil). Nominal Rupiah
 * bulat, tanggal kalender WIB. Biaya tidak dihapus: yang salah catat DIBATALKAN dan tidak dihitung lagi.
 */
export const EXPENSE_CATEGORIES = {
  transport: 'Transportasi',
  akomodasi: 'Akomodasi',
  konsumsi: 'Konsumsi',
  tiket: 'Tiket masuk dan retribusi',
  pemandu: 'Pemandu dan tenaga lapangan',
  perlengkapan: 'Perlengkapan dan dokumentasi',
  pemasaran: 'Pemasaran',
  operasional: 'Operasional kantor',
  lainnya: 'Lainnya',
} as const;
export type ExpenseCategory = keyof typeof EXPENSE_CATEGORIES;

/**
 * Jenis biaya untuk laporan laba rugi. HPP (harga pokok penjualan) = biaya langsung untuk menjalankan trip;
 * operasional = biaya usaha secara umum. Ditentukan dari kategori, jadi Owner tidak perlu memilih dua kali.
 */
export type ExpenseKind = 'hpp' | 'operasional';
export const EXPENSE_KIND: Record<ExpenseCategory, ExpenseKind> = {
  transport: 'hpp',
  akomodasi: 'hpp',
  konsumsi: 'hpp',
  tiket: 'hpp',
  pemandu: 'hpp',
  perlengkapan: 'hpp',
  pemasaran: 'operasional',
  operasional: 'operasional',
  lainnya: 'operasional',
};
export const KIND_LABEL: Record<ExpenseKind, string> = { hpp: 'HPP', operasional: 'Operasional' };
export const kindOf = (category: string): ExpenseKind =>
  (EXPENSE_KIND as Record<string, ExpenseKind>)[category] ?? 'operasional';
export const categoryLabel = (key: string) =>
  (EXPENSE_CATEGORIES as Record<string, string>)[key] ?? key;

export const EXPENSE_MAX = 999_999_999_999;
export const DESCRIPTION_MIN = 3;
export const DESCRIPTION_MAX = 200;

export type ExpenseError =
  'tanggal' | 'kategori' | 'keterangan' | 'nominal' | 'cakupan' | 'tidak-ditemukan';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso && iso >= '2020-01-01';
}

export interface ExpenseInput {
  actorId: string;
  spentOn: string;
  category: string;
  description: string;
  /** Rupiah bulat. */
  amount: number;
  /** Nominal sudah termasuk PPN masukan. */
  includesPpn?: boolean;
  /** `umum`, `private`, atau UUID paket Open Trip. */
  scope: string;
}

export async function recordExpense(
  db: Db,
  input: ExpenseInput,
): Promise<{ ok: true; id: string } | { ok: false; error: ExpenseError }> {
  const description = input.description.trim().replace(/\s+/g, ' ');
  if (!validDate(input.spentOn)) return { ok: false, error: 'tanggal' };
  if (!Object.hasOwn(EXPENSE_CATEGORIES, input.category)) return { ok: false, error: 'kategori' };
  if (description.length < DESCRIPTION_MIN || description.length > DESCRIPTION_MAX) {
    return { ok: false, error: 'keterangan' };
  }
  if (!Number.isSafeInteger(input.amount) || input.amount < 1 || input.amount > EXPENSE_MAX) {
    return { ok: false, error: 'nominal' };
  }

  return db.transaction(async (tx) => {
    let tripType: 'open' | 'private' | null = null;
    let tripId: string | null = null;
    let scopeLabel = 'Umum';
    if (input.scope === 'private') {
      tripType = 'private';
      scopeLabel = 'Private Trip';
    } else if (input.scope !== 'umum') {
      if (!UUID.test(input.scope)) return { ok: false as const, error: 'cakupan' as const };
      const [trip] = await tx
        .select({ id: trips.id, title: trips.title })
        .from(trips)
        .where(and(eq(trips.id, input.scope), eq(trips.type, 'open'), isNull(trips.deletedAt)));
      if (!trip) return { ok: false as const, error: 'cakupan' as const };
      tripType = 'open';
      tripId = trip.id;
      scopeLabel = trip.title;
    }
    const [row] = await tx
      .insert(expenses)
      .values({
        spentOn: input.spentOn,
        category: input.category,
        description,
        amount: input.amount,
        includesPpn: input.includesPpn === true,
        tripType,
        tripId,
        createdBy: input.actorId,
      })
      .returning({ id: expenses.id });
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'expense.created',
      entity: 'expense',
      entityId: row!.id,
      after: {
        tanggal: input.spentOn,
        kategori: input.category,
        nominal: input.amount,
        termasukPpn: input.includesPpn === true,
        cakupan: scopeLabel,
      },
    });
    return { ok: true as const, id: row!.id };
  });
}

/** Membatalkan catatan biaya (tidak dihitung lagi di laporan). Sudah dibatalkan atau tidak ada: `tidak-ditemukan`. */
export async function voidExpense(
  db: Db,
  input: { id: string; actorId: string },
): Promise<{ ok: true } | { ok: false; error: 'tidak-ditemukan' }> {
  if (!UUID.test(input.id)) return { ok: false, error: 'tidak-ditemukan' };
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(expenses)
      .set({ voidedAt: new Date(), voidedBy: input.actorId })
      .where(and(eq(expenses.id, input.id), isNull(expenses.voidedAt)))
      .returning({
        id: expenses.id,
        spentOn: expenses.spentOn,
        category: expenses.category,
        amount: expenses.amount,
      });
    if (!row) return { ok: false as const, error: 'tidak-ditemukan' as const };
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'expense.voided',
      entity: 'expense',
      entityId: row.id,
      before: { tanggal: row.spentOn, kategori: row.category, nominal: row.amount },
    });
    return { ok: true as const };
  });
}

export interface ExpenseRow {
  id: string;
  spentOn: string;
  category: string;
  description: string;
  amount: number;
  includesPpn: boolean;
  tripType: 'open' | 'private' | null;
  tripTitle: string | null;
  createdByName: string | null;
}

/** Biaya yang masih berlaku pada bulan `YYYY-MM` (atau semua bila `month` null), terbaru di atas. */
export async function listExpenses(
  db: Executor,
  month: string | null,
  limit = 500,
): Promise<ExpenseRow[]> {
  const rows = await db
    .select({
      id: expenses.id,
      spentOn: expenses.spentOn,
      category: expenses.category,
      description: expenses.description,
      amount: expenses.amount,
      includesPpn: expenses.includesPpn,
      tripType: expenses.tripType,
      tripTitle: trips.title,
      createdByName: users.name,
    })
    .from(expenses)
    .leftJoin(trips, eq(trips.id, expenses.tripId))
    .leftJoin(users, eq(users.id, expenses.createdBy))
    .where(
      and(
        isNull(expenses.voidedAt),
        month ? sql`left(${expenses.spentOn}::text, 7) = ${month}` : undefined,
      ),
    )
    .orderBy(desc(expenses.spentOn), desc(expenses.createdAt), desc(expenses.id))
    .limit(limit);
  return rows;
}

/** Paket Open Trip untuk pilihan cakupan biaya. */
export async function listOpenTripsForExpense(db: Executor) {
  return db
    .select({ id: trips.id, title: trips.title })
    .from(trips)
    .where(and(eq(trips.type, 'open'), isNull(trips.deletedAt)))
    .orderBy(trips.title);
}
