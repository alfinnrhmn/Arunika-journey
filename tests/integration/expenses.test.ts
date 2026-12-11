import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, expenses, users } from '../../src/server/db/schema';
import { listExpenses, recordExpense, voidExpense } from '../../src/features/expenses';
import { makeTrip } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const MONTH = '2032-05';

async function owner() {
  const [u] = await db()
    .insert(users)
    .values({ email: `owner-${uuidv7()}@example.com`, name: 'Reza', role: 'owner' })
    .returning();
  return u!;
}

const base = {
  spentOn: `${MONTH}-10`,
  category: 'transport',
  description: 'Sewa bus pariwisata',
  amount: 1_500_000,
  scope: 'umum',
};

describe('biaya operasional', () => {
  it('mencatat biaya dengan audit, lalu membatalkannya tanpa menghapus jejak', async () => {
    const actor = await owner();
    const trip = await makeTrip({ title: `Trip biaya ${uuidv7().slice(-6)}` });
    const before = (await listExpenses(db(), MONTH)).length;

    const a = await recordExpense(db(), { ...base, actorId: actor.id });
    const b = await recordExpense(db(), {
      ...base,
      actorId: actor.id,
      description: '  Tiket   masuk\nBromo ',
      scope: trip.id,
      amount: 250_000,
    });
    const c = await recordExpense(db(), { ...base, actorId: actor.id, scope: 'private' });
    expect([a.ok, b.ok, c.ok]).toEqual([true, true, true]);
    if (!a.ok || !b.ok || !c.ok) return;

    const rows = await listExpenses(db(), MONTH);
    expect(rows.length).toBe(before + 3);
    expect(rows.find((r) => r.id === b.id)).toMatchObject({
      description: 'Tiket masuk Bromo',
      tripType: 'open',
      tripTitle: trip.title,
      amount: 250_000,
      includesPpn: false,
      createdByName: 'Reza',
    });
    expect(rows.find((r) => r.id === c.id)?.tripType).toBe('private');
    const withPpn = await recordExpense(db(), { ...base, actorId: actor.id, includesPpn: true });
    expect(withPpn.ok).toBe(true);
    if (withPpn.ok) {
      const row = (await listExpenses(db(), MONTH)).find((r) => r.id === withPpn.id);
      expect(row?.includesPpn).toBe(true);
    }
    expect(rows.find((r) => r.id === a.id)?.tripType).toBeNull();

    const created = await db().select().from(auditLogs).where(eq(auditLogs.entityId, a.id));
    expect(created.map((l) => l.action)).toEqual(['expense.created']);

    expect(await voidExpense(db(), { id: a.id, actorId: actor.id })).toEqual({ ok: true });
    expect((await listExpenses(db(), MONTH)).some((r) => r.id === a.id)).toBe(false);
    // Barisnya tetap ada (hanya ditandai batal) dan audit mencatatnya.
    const [kept] = await db().select().from(expenses).where(eq(expenses.id, a.id));
    expect(kept?.voidedAt).not.toBeNull();
    expect(kept?.voidedBy).toBe(actor.id);
    const logs = await db().select().from(auditLogs).where(eq(auditLogs.entityId, a.id));
    expect(logs.map((l) => l.action).sort()).toEqual(['expense.created', 'expense.voided']);
    // Membatalkan dua kali, atau id ngawur, tidak berefek.
    expect(await voidExpense(db(), { id: a.id, actorId: actor.id })).toEqual({
      ok: false,
      error: 'tidak-ditemukan',
    });
    expect(await voidExpense(db(), { id: 'ngawur', actorId: actor.id })).toEqual({
      ok: false,
      error: 'tidak-ditemukan',
    });
  });

  it('menolak masukan yang tidak valid dan tidak menulis apa pun', async () => {
    const actor = await owner();
    const before = (await listExpenses(db(), null)).length;
    const bad = async (over: Partial<typeof base>) =>
      (await recordExpense(db(), { ...base, actorId: actor.id, ...over })) as { error?: string };
    expect((await bad({ spentOn: '2032-02-30' })).error).toBe('tanggal');
    expect((await bad({ spentOn: '10/05/2032' })).error).toBe('tanggal');
    expect((await bad({ category: 'ngawur' })).error).toBe('kategori');
    expect((await bad({ description: 'ab' })).error).toBe('keterangan');
    expect((await bad({ description: 'x'.repeat(201) })).error).toBe('keterangan');
    expect((await bad({ amount: 0 })).error).toBe('nominal');
    expect((await bad({ amount: -5 })).error).toBe('nominal');
    expect((await bad({ amount: 1.5 })).error).toBe('nominal');
    expect((await bad({ amount: 1_000_000_000_000 })).error).toBe('nominal');
    expect((await bad({ scope: 'bukan-uuid' })).error).toBe('cakupan');
    expect((await bad({ scope: uuidv7() })).error).toBe('cakupan');
    expect((await listExpenses(db(), null)).length).toBe(before);
  });
});
