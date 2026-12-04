import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, sessions, users } from '../../src/server/db/schema';
import { signInStaff } from '../../src/server/auth/session';
import { createStaffUser } from '../../src/server/auth/users';
import { isStaffError } from '../../src/features/staff/admin';
import {
  ROLE_PASSWORD_MAX_FAILS,
  changeStaffRole,
  getRoleChangeTarget,
} from '../../src/features/staff/role';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const PASSWORD = 'sandi-uji-yang-cukup-panjang';
const code = (e: unknown) => (isStaffError(e) ? e.code : 'bukan-StaffError');
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );
let ipSeq = 0;
const ip = () => `10.91.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;
const req = () => new Request('http://localhost:4321/dashboard/masuk', { method: 'POST' });

async function staff(role: 'owner' | 'admin_ops', twoFactor = true) {
  const email = `role-${uid()}@uji.example`;
  const u = await createStaffUser(db(), { email, name: 'Staf Peran', role, password: PASSWORD });
  if (twoFactor) await db().update(users).set({ twoFactorEnabled: true }).where(eq(users.id, u.id));
  return { ...u, email };
}
const roleOf = async (id: string) =>
  (await db().select({ role: users.role }).from(users).where(eq(users.id, id)))[0]!.role;

describe('ubah peran staf', () => {
  it('Owner menaikkan Admin Operasional menjadi Owner; tercatat di audit tanpa email', async () => {
    const owner = await staff('owner');
    const admin = await staff('admin_ops');
    const target = await getRoleChangeTarget(db(), { userId: admin.id, actorId: owner.id });
    expect(target.next).toBe('owner');

    const out = await changeStaffRole(db(), {
      userId: admin.id,
      actorId: owner.id,
      to: 'owner',
      password: PASSWORD,
    });
    expect(out).toEqual({ from: 'admin_ops', to: 'owner' });
    expect(await roleOf(admin.id)).toBe('owner');

    const [log] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, admin.id), eq(auditLogs.action, 'user.role_changed')));
    expect(log!.actorId).toBe(owner.id);
    expect(log!.diff).toEqual({ before: { role: 'admin_ops' }, after: { role: 'owner' } });
    expect(JSON.stringify(log)).not.toContain(admin.email);
  });

  it('turun ke Admin Operasional mencabut semua sesi', async () => {
    const owner = await staff('owner');
    const other = await staff('owner', false);
    expect((await signInStaff(req(), { email: other.email, password: PASSWORD }, ip())).ok).toBe(
      true,
    );
    await db().update(users).set({ twoFactorEnabled: true }).where(eq(users.id, other.id));
    expect(
      await db().select().from(sessions).where(eq(sessions.userId, other.id)),
    ).not.toHaveLength(0);

    await changeStaffRole(db(), {
      userId: other.id,
      actorId: owner.id,
      to: 'admin_ops',
      password: PASSWORD,
    });
    expect(await roleOf(other.id)).toBe('admin_ops');
    expect(await db().select().from(sessions).where(eq(sessions.userId, other.id))).toHaveLength(0);
  });

  it('kata sandi salah ditolak dan dibatasi; peran tidak berubah', async () => {
    const owner = await staff('owner');
    const admin = await staff('admin_ops');
    for (let i = 0; i < ROLE_PASSWORD_MAX_FAILS; i++) {
      const e = await fail(
        changeStaffRole(db(), {
          userId: admin.id,
          actorId: owner.id,
          to: 'owner',
          password: 'salah',
        }),
      );
      expect(code(e)).toBe('invalid_input');
      expect((e as { detail: { issues: { sandi: string } } }).detail.issues.sandi).toBe(
        'Kata sandi salah.',
      );
    }
    // Setelah batas, kata sandi benar pun ditolak sampai jendela berakhir.
    const blocked = await fail(
      changeStaffRole(db(), {
        userId: admin.id,
        actorId: owner.id,
        to: 'owner',
        password: PASSWORD,
      }),
    );
    expect((blocked as { detail: { issues: { sandi: string } } }).detail.issues.sandi).toContain(
      'Terlalu banyak',
    );
    expect(await roleOf(admin.id)).toBe('admin_ops');
  });

  it('menolak diri sendiri, belum 2FA, nonaktif, peran asing, dan pelaku bukan Owner', async () => {
    const owner = await staff('owner');
    const admin = await staff('admin_ops');
    const no2fa = await staff('admin_ops', false);
    const disabled = await staff('admin_ops');
    await db().update(users).set({ status: 'disabled' }).where(eq(users.id, disabled.id));
    const go = (userId: string, actorId: string, to = 'owner') =>
      fail(changeStaffRole(db(), { userId, actorId, to, password: PASSWORD }));

    expect(code(await go(owner.id, owner.id, 'admin_ops'))).toBe('self');
    expect(code(await go(no2fa.id, owner.id))).toBe('invalid_state');
    expect(code(await go(disabled.id, owner.id))).toBe('invalid_state');
    expect(code(await go(admin.id, owner.id, 'superadmin'))).toBe('invalid_input');
    expect(code(await go(admin.id, owner.id, 'admin_ops'))).toBe('invalid_state');
    expect(code(await go(uuidv7(), owner.id))).toBe('not_found');
    // Admin Operasional (mis. sesi lama setelah diturunkan) tidak bisa mengubah peran siapa pun.
    expect(code(await go(no2fa.id, admin.id))).toBe('forbidden');
    expect(
      code(await fail(getRoleChangeTarget(db(), { userId: owner.id, actorId: owner.id }))),
    ).toBe('self');
  });

  it('dua Owner saling menurunkan bersamaan: selalu tersisa satu Owner', async () => {
    const a = await staff('owner');
    const b = await staff('owner');
    const results = await Promise.allSettled([
      changeStaffRole(db(), { userId: b.id, actorId: a.id, to: 'admin_ops', password: PASSWORD }),
      changeStaffRole(db(), { userId: a.id, actorId: b.id, to: 'admin_ops', password: PASSWORD }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(code(rejected.reason)).toBe('forbidden');
    expect([await roleOf(a.id), await roleOf(b.id)].sort()).toEqual(['admin_ops', 'owner']);
  });
});
