import { sql } from 'drizzle-orm';
import { boolean, check, date, index, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { idr, pk, timestamps, tstz } from './_helpers';
import { trips, tripType } from './catalog';
import { users } from './users';

/**
 * Biaya operasional yang dicatat Owner (transportasi, akomodasi, konsumsi, dst.). Dipakai laporan untuk menghitung
 * pendapatan bersih = uang masuk - refund - biaya. Tidak pernah dihapus: salah catat dibatalkan (`voided_*`) dan
 * tidak dihitung lagi, jejaknya tetap ada. `trip_type` kosong = biaya umum (tidak terkait satu jenis trip);
 * `trip_type = 'private'` = biaya Private Trip; `trip_type = 'open'` boleh disertai `trip_id` paket tertentu.
 */
export const expenses = pgTable(
  'expenses',
  {
    id: pk(),
    /** Tanggal biaya terjadi (kalender WIB). */
    spentOn: date('spent_on', { mode: 'string' }).notNull(),
    /** Kunci kategori dari features/expenses (divalidasi di server). */
    category: text('category').notNull(),
    description: text('description').notNull(),
    amount: idr('amount').notNull(),
    /** Nominal sudah termasuk PPN masukan (dikreditkan hanya bila PPN usaha > 0, lihat laporan). */
    includesPpn: boolean('includes_ppn').notNull().default(false),
    tripType: tripType('trip_type'),
    tripId: uuid('trip_id').references(() => trips.id, { onDelete: 'restrict' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    voidedAt: tstz('voided_at'),
    voidedBy: uuid('voided_by').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    check('expenses_amount_positive', sql`${t.amount} > 0`),
    // Paket tertentu hanya untuk Open Trip; Private Trip dan biaya umum tidak punya paket.
    check('expenses_trip_scope', sql`${t.tripId} is null or ${t.tripType} = 'open'`),
    index('expenses_spent_on_idx').on(t.spentOn),
  ],
);
