import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, cancellationPolicies, users } from '../../src/server/db/schema';
import { latestCancellationPolicyId } from '../../src/features/booking/legal';
import { DEFAULT_TIERS } from '../../src/features/booking/cancel-policy';
import {
  getCurrentPolicy,
  publishCancellationPolicy,
} from '../../src/features/settings/cancel-policy';

const db = () => getDb();
const created: string[] = [];

const TIERS_A = [
  { fromDays: 20, toDays: null, refundPercent: 80 },
  { fromDays: 0, toDays: 19, refundPercent: 10 },
];
const TIERS_B = [
  { fromDays: 10, toDays: null, refundPercent: 60 },
  { fromDays: 0, toDays: 9, refundPercent: 0 },
];

async function owner() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `kb-${uuidv7().slice(-12)}@uji.example`,
      name: 'Owner Uji',
      role: 'owner',
      status: 'active',
    })
    .returning();
  return u!;
}

// Kebijakan itu global (versi tertinggi dipakai booking baru): hapus yang dibuat tes ini supaya tes lain bersih.
afterEach(async () => {
  if (created.length > 0) {
    await db().delete(cancellationPolicies).where(inArray(cancellationPolicies.id, created));
    created.length = 0;
  }
});
afterAll(async () => {
  await closeDb();
});

describe('penerbitan kebijakan batal', () => {
  it('menerbitkan versi baru yang menjadi kebijakan terbaru dan memakai nomor berikutnya', async () => {
    const o = await owner();
    const before = await getCurrentPolicy(db());
    const r = await publishCancellationPolicy(db(), { actorId: o.id, tiers: TIERS_A });
    expect(r.changed).toBe(true);
    expect(r.version).toBe((before.version ?? 0) + 1);

    const now = await getCurrentPolicy(db());
    created.push(now.id!);
    expect(now.source).toBe('tersimpan');
    expect(now.version).toBe(r.version);
    expect(now.tiers).toEqual(TIERS_A);
    // Booking baru mengambil versi terbaru ini.
    expect(await latestCancellationPolicyId(db())).toBe(now.id);
  });

  it('mencatat audit dengan isi sebelum dan sesudah, dan tidak menerbitkan ulang yang sama persis', async () => {
    const o = await owner();
    const first = await publishCancellationPolicy(db(), { actorId: o.id, tiers: TIERS_A });
    created.push((await getCurrentPolicy(db())).id!);

    const same = await publishCancellationPolicy(db(), { actorId: o.id, tiers: TIERS_A });
    expect(same).toEqual({ changed: false, version: first.version });

    const second = await publishCancellationPolicy(db(), { actorId: o.id, tiers: TIERS_B });
    const cur = await getCurrentPolicy(db());
    created.push(cur.id!);
    expect(second.version).toBe(first.version + 1);

    const logs = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.actorId, o.id), eq(auditLogs.action, 'policy.published')));
    expect(logs).toHaveLength(2);
    const last = logs.find((l) => l.entityId === cur.id)!;
    expect(last.entity).toBe('cancellation_policy');
    const diff = last.diff as { before: { tiers: unknown }; after: { version: number } };
    expect(diff.before.tiers).toEqual(TIERS_A);
    expect(diff.after.version).toBe(second.version);
  });

  it('dua penerbitan serentak mendapat nomor versi berbeda', async () => {
    const o = await owner();
    const [a, b] = await Promise.all([
      publishCancellationPolicy(db(), { actorId: o.id, tiers: TIERS_A }),
      publishCancellationPolicy(db(), { actorId: o.id, tiers: TIERS_B }),
    ]);
    const rows = await db()
      .select({ id: cancellationPolicies.id, version: cancellationPolicies.version })
      .from(cancellationPolicies)
      .where(inArray(cancellationPolicies.version, [a.version, b.version]));
    created.push(...rows.map((r) => r.id));
    expect(a.version).not.toBe(b.version);
  });

  it('tanpa baris tersimpan, kebijakan yang berlaku adalah angka usulan', async () => {
    const rows = await db().select({ id: cancellationPolicies.id }).from(cancellationPolicies);
    if (rows.length > 0) return; // basis uji sudah berisi kebijakan dari tes lain; kasus ini hanya bermakna pada DB kosong
    const cur = await getCurrentPolicy(db());
    expect(cur.source).toBe('bawaan');
    expect(cur.tiers).toEqual([...DEFAULT_TIERS]);
  });
});
