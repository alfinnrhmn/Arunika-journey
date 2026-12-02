import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import {
  accounts,
  auditLogs,
  outbox,
  sessions,
  users,
  verifications,
} from '../../src/server/db/schema';
import { signInStaff } from '../../src/server/auth/session';
import { createStaffUser } from '../../src/server/auth/users';
import { hashToken } from '../../src/features/booking/draft';
import {
  acceptInvite,
  cancelInvite,
  getInvite,
  inviteStaff,
  isStaffError,
  listStaff,
  parseInviteForm,
  resendInvite,
  setStaffActive,
} from '../../src/features/staff/admin';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const PASSWORD = 'sandi-uji-yang-cukup-panjang';
const NEW_PASSWORD = 'sandi-baru-yang-cukup-panjang';
const req = () => new Request('http://localhost:4321/dashboard/masuk', { method: 'POST' });
let ipSeq = 0;
const ip = () => `10.88.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;
const code = (e: unknown) => (isStaffError(e) ? e.code : 'bukan-StaffError');
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

async function staff(role: 'owner' | 'admin_ops' = 'admin_ops') {
  const email = `stf-${uid()}@uji.example`;
  const u = await createStaffUser(db(), { email, name: 'Staf Uji', role, password: PASSWORD });
  return { ...u, email };
}
const invite = async (
  actorId: string,
  over: Partial<{ email: string; name: string; message: string }> = {},
) =>
  inviteStaff(db(), {
    email: `und-${uid()}@uji.example`,
    name: 'Calon Admin',
    message: '',
    actorId,
    ...over,
  });

describe('parseInviteForm', () => {
  it('menerima isian sah, memangkas, dan huruf kecil pada email', () => {
    const r = parseInviteForm({
      email: '  Bagas@Uji.Example ',
      nama: ' Bagas W ',
      pesan: ' halo ',
    });
    expect(r).toEqual({
      ok: true,
      value: { email: 'bagas@uji.example', name: 'Bagas W', message: 'halo' },
    });
  });
  it('menolak email salah, nama pendek, dan pesan terlalu panjang', () => {
    const r = parseInviteForm({ email: 'bukan-email', nama: 'A', pesan: 'x'.repeat(301) });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.issues).sort()).toEqual(['email', 'nama', 'pesan']);
  });
});

describe('inviteStaff', () => {
  it('membuat Admin Operasional berstatus diundang; token mentah tidak disimpan, hanya hash', async () => {
    const owner = await staff('owner');
    const { userId, token } = await invite(owner.id, {
      name: 'Bagas Wicaksono',
      message: 'Selamat bergabung',
    });

    const [u] = await db().select().from(users).where(eq(users.id, userId));
    expect(u).toMatchObject({ role: 'admin_ops', status: 'invited', emailVerified: false });

    const v = await db()
      .select()
      .from(verifications)
      .where(eq(verifications.identifier, `staff-invite:${userId}`));
    expect(v).toHaveLength(1);
    expect(v[0]!.value).toBe(hashToken(token));
    expect(v[0]!.value).not.toContain(token);
    expect(v[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect(v[0]!.expiresAt.getTime()).toBeLessThan(Date.now() + 8 * 86_400_000);

    const [mail] = await db().select().from(outbox).where(eq(outbox.toAddress, u!.email));
    expect(mail).toMatchObject({ template: 'staff_invite', channel: 'email', status: 'pending' });
    expect(mail!.payload).toMatchObject({
      nama: 'Bagas Wicaksono',
      pesan: 'Selamat bergabung',
      link: `/dashboard/undangan/${token}`,
    });
  });

  it('audit tidak memuat email maupun nama', async () => {
    const owner = await staff('owner');
    const email = `audit-${uid()}@uji.example`;
    const { userId } = await invite(owner.id, { email, name: 'Nama Rahasia Tim' });
    const [a] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, userId), eq(auditLogs.action, 'user.invited')));
    expect(a).toMatchObject({ actorId: owner.id, entity: 'user' });
    const dump = JSON.stringify(a);
    expect(dump).not.toContain(email);
    expect(dump).not.toContain('Nama Rahasia');
  });

  it('email yang sudah terdaftar ditolak (tanpa membedakan huruf besar kecil); isian salah ditolak', async () => {
    const owner = await staff('owner');
    const existing = await staff();
    expect(code(await fail(invite(owner.id, { email: existing.email.toUpperCase() })))).toBe(
      'duplicate',
    );
    expect(code(await fail(invite(owner.id, { email: 'salah' })))).toBe('invalid_input');
  });
});

describe('menerima undangan', () => {
  it('membuat akun aktif dengan sandi ter-hash, menghabiskan token, dan bisa masuk', async () => {
    const owner = await staff('owner');
    const email = `terima-${uid()}@uji.example`;
    const { userId, token } = await invite(owner.id, { email });

    expect(await getInvite(db(), token)).toMatchObject({ userId, email });
    await acceptInvite(db(), { token, password: NEW_PASSWORD });

    const [u] = await db().select().from(users).where(eq(users.id, userId));
    expect(u).toMatchObject({ status: 'active', emailVerified: true, role: 'admin_ops' });
    const [acc] = await db().select().from(accounts).where(eq(accounts.userId, userId));
    expect(acc!.providerId).toBe('credential');
    expect(acc!.password).toBeTruthy();
    expect(acc!.password).not.toContain(NEW_PASSWORD);

    // Token sekali pakai.
    expect(await getInvite(db(), token)).toBeNull();
    expect(code(await fail(acceptInvite(db(), { token, password: NEW_PASSWORD })))).toBe(
      'invite_invalid',
    );

    const login = await signInStaff(req(), { email, password: NEW_PASSWORD }, ip());
    expect(login.ok).toBe(true);
    const [audit] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, userId), eq(auditLogs.action, 'user.invite_accepted')));
    expect(audit!.actorId).toBe(userId);
  });

  it('dua permintaan serentak dengan token sama: tepat satu berhasil', async () => {
    const owner = await staff('owner');
    const { userId, token } = await invite(owner.id);
    const results = await Promise.allSettled([
      acceptInvite(db(), { token, password: NEW_PASSWORD }),
      acceptInvite(db(), { token, password: `${NEW_PASSWORD}-lain` }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(code(rejected.reason)).toBe('invite_invalid');
    const accs = await db().select().from(accounts).where(eq(accounts.userId, userId));
    expect(accs).toHaveLength(1);
  });

  it('token salah atau kosong ditolak; token kedaluwarsa ditolak dan tampil sebagai kedaluwarsa', async () => {
    const owner = await staff('owner');
    const { userId, token } = await invite(owner.id);
    expect(await getInvite(db(), 'token-ngawur')).toBeNull();
    expect(await getInvite(db(), '')).toBeNull();
    expect(
      code(await fail(acceptInvite(db(), { token: 'token-ngawur', password: NEW_PASSWORD }))),
    ).toBe('invite_invalid');

    await db()
      .update(verifications)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(verifications.identifier, `staff-invite:${userId}`));
    expect(await getInvite(db(), token)).toBeNull();
    expect(code(await fail(acceptInvite(db(), { token, password: NEW_PASSWORD })))).toBe(
      'invite_invalid',
    );
    const row = (await listStaff(db())).find((r) => r.id === userId);
    expect(row?.status).toBe('invite_expired');
  });

  it('sandi lemah ditolak tanpa menghabiskan token', async () => {
    const owner = await staff('owner');
    const email = `lemah-${uid()}@uji.example`;
    const { token } = await invite(owner.id, { email });
    const short = await fail(acceptInvite(db(), { token, password: 'pendek' }));
    expect(code(short)).toBe('invalid_input');
    expect(code(await fail(acceptInvite(db(), { token, password: email })))).toBe('invalid_input');
    expect(await getInvite(db(), token)).not.toBeNull();
  });
});

describe('kirim ulang dan batalkan undangan', () => {
  it('kirim ulang mematikan tautan lama dan memberi yang baru', async () => {
    const owner = await staff('owner');
    const { userId, token: first } = await invite(owner.id);
    const { token: second } = await resendInvite(db(), { userId, actorId: owner.id });
    expect(second).not.toBe(first);
    expect(await getInvite(db(), first)).toBeNull();
    expect(await getInvite(db(), second)).not.toBeNull();
    const v = await db()
      .select()
      .from(verifications)
      .where(eq(verifications.identifier, `staff-invite:${userId}`));
    expect(v).toHaveLength(1);
  });

  it('kirim ulang hanya untuk yang masih diundang; pengguna aktif ditolak, id ngawur tidak ditemukan', async () => {
    const owner = await staff('owner');
    const active = await staff();
    expect(code(await fail(resendInvite(db(), { userId: active.id, actorId: owner.id })))).toBe(
      'invalid_state',
    );
    expect(code(await fail(resendInvite(db(), { userId: 'bukan-uuid', actorId: owner.id })))).toBe(
      'not_found',
    );
    expect(code(await fail(resendInvite(db(), { userId: uuidv7(), actorId: owner.id })))).toBe(
      'not_found',
    );
  });

  it('batalkan menghapus pengguna dan token; email bisa diundang lagi; pengguna aktif tidak bisa dibatalkan', async () => {
    const owner = await staff('owner');
    const email = `batal-${uid()}@uji.example`;
    const { userId, token } = await invite(owner.id, { email });
    await cancelInvite(db(), { userId, actorId: owner.id });
    expect(await getInvite(db(), token)).toBeNull();
    expect(await db().select().from(users).where(eq(users.id, userId))).toHaveLength(0);
    await expect(invite(owner.id, { email })).resolves.toMatchObject({
      userId: expect.any(String),
    });

    const active = await staff();
    expect(code(await fail(cancelInvite(db(), { userId: active.id, actorId: owner.id })))).toBe(
      'invalid_state',
    );
  });
});

describe('nonaktifkan dan aktifkan', () => {
  it('nonaktif menghapus semua sesi, menolak masuk, dan bisa diaktifkan lagi', async () => {
    const owner = await staff('owner');
    const admin = await staff();
    const login = await signInStaff(req(), { email: admin.email, password: PASSWORD }, ip());
    expect(login.ok).toBe(true);
    expect(
      await db().select().from(sessions).where(eq(sessions.userId, admin.id)),
    ).not.toHaveLength(0);

    await setStaffActive(db(), { userId: admin.id, actorId: owner.id, active: false });
    expect(await db().select().from(sessions).where(eq(sessions.userId, admin.id))).toHaveLength(0);
    const blocked = await signInStaff(req(), { email: admin.email, password: PASSWORD }, ip());
    expect(blocked).toMatchObject({ ok: false, reason: 'inactive' });

    await setStaffActive(db(), { userId: admin.id, actorId: owner.id, active: true });
    expect((await signInStaff(req(), { email: admin.email, password: PASSWORD }, ip())).ok).toBe(
      true,
    );
    const acts = await db().select().from(auditLogs).where(eq(auditLogs.entityId, admin.id));
    expect(acts.map((a) => a.action)).toEqual(
      expect.arrayContaining(['user.deactivated', 'user.reactivated']),
    );
  });

  it('tidak bisa mengubah diri sendiri atau akun Owner (bahkan oleh Owner lain)', async () => {
    const owner = await staff('owner');
    const otherOwner = await staff('owner');
    expect(
      code(
        await fail(setStaffActive(db(), { userId: owner.id, actorId: owner.id, active: false })),
      ),
    ).toBe('self');
    expect(
      code(
        await fail(
          setStaffActive(db(), { userId: otherOwner.id, actorId: owner.id, active: false }),
        ),
      ),
    ).toBe('owner_protected');
    const [u] = await db().select().from(users).where(eq(users.id, otherOwner.id));
    expect(u!.status).toBe('active');
  });

  it('aturan status: tak bisa menonaktifkan yang diundang, mengaktifkan yang sudah aktif, atau akun tanpa kredensial', async () => {
    const owner = await staff('owner');
    const { userId } = await invite(owner.id);
    expect(
      code(await fail(setStaffActive(db(), { userId, actorId: owner.id, active: false }))),
    ).toBe('invalid_state');
    const active = await staff();
    expect(
      code(
        await fail(setStaffActive(db(), { userId: active.id, actorId: owner.id, active: true })),
      ),
    ).toBe('invalid_state');
    // Dinonaktifkan paksa tanpa pernah punya kredensial (mis. data lama): tidak boleh langsung aktif.
    await db().update(users).set({ status: 'disabled' }).where(eq(users.id, userId));
    expect(
      code(await fail(setStaffActive(db(), { userId, actorId: owner.id, active: true }))),
    ).toBe('invalid_state');
  });
});

describe('listStaff', () => {
  it('Owner dulu; status diundang, aktif, dan nonaktif terpetakan', async () => {
    const owner = await staff('owner');
    const admin = await staff();
    const { userId } = await invite(owner.id);
    const off = await staff();
    await setStaffActive(db(), { userId: off.id, actorId: owner.id, active: false });

    const rows = await listStaff(db());
    const by = (id: string) => rows.find((r) => r.id === id)!;
    expect(by(owner.id).status).toBe('active');
    expect(by(admin.id).status).toBe('active');
    expect(by(userId).status).toBe('invited');
    expect(by(off.id).status).toBe('disabled');
    const firstAdmin = rows.findIndex((r) => r.role === 'admin_ops');
    const lastOwner = rows.map((r) => r.role).lastIndexOf('owner');
    expect(lastOwner).toBeLessThan(firstAdmin);
  });
});
