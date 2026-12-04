import { afterAll, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import {
  accessRequests,
  auditLogs,
  outbox,
  sessions,
  users,
  verifications,
} from '../../src/server/db/schema';
import { signInStaff } from '../../src/server/auth/session';
import { createStaffUser } from '../../src/server/auth/users';
import { hashToken } from '../../src/features/booking/draft';
import { acceptInvite, inviteStaff, isStaffError } from '../../src/features/staff/admin';
import {
  approveAccessRequest,
  countPendingAccessRequests,
  listAccessRequests,
  parseAccessForm,
  purgeOldAccessRequests,
  rejectAccessRequest,
  submitAccessRequest,
} from '../../src/features/staff/access';
import {
  getReset,
  getTwoFactorResetTarget,
  issueResetLink,
  issueResetLinkCli,
  requestPasswordReset,
  resetPassword,
  resetStaffTwoFactor,
} from '../../src/features/staff/recovery';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const PASSWORD = 'sandi-uji-yang-cukup-panjang';
const NEW_PASSWORD = 'sandi-baru-yang-cukup-panjang';
const req = () => new Request('http://localhost:4321/dashboard/masuk', { method: 'POST' });
let ipSeq = 0;
const ip = () => `10.89.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;
const code = (e: unknown) => (isStaffError(e) ? e.code : 'bukan-StaffError');
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

async function staff(role: 'owner' | 'admin_ops' = 'admin_ops') {
  const email = `rcv-${uid()}@uji.example`;
  const u = await createStaffUser(db(), {
    email,
    name: 'Staf Pemulihan',
    role,
    password: PASSWORD,
  });
  return { ...u, email };
}
const tokenRows = (userId: string, kind: 'reset' | 'invite' = 'reset') =>
  db()
    .select()
    .from(verifications)
    .where(eq(verifications.identifier, `staff-${kind}:${userId}`));
const mailTo = (email: string, template: string) =>
  db()
    .select()
    .from(outbox)
    .where(and(eq(outbox.toAddress, email), eq(outbox.template, template)));
const linkToken = (p: unknown) =>
  String((p as { link: string }).link)
    .split('/')
    .pop()!;

describe('lupa kata sandi (publik)', () => {
  it('akun aktif: token berhasil dibuat (hanya hash), email diantrekan; permintaan ulang mengganti token', async () => {
    const u = await staff();
    await requestPasswordReset(db(), { email: u.email.toUpperCase() });
    const [row] = await tokenRows(u.id);
    expect(row).toBeTruthy();
    expect(row!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(row!.expiresAt.getTime()).toBeLessThan(Date.now() + 70 * 60_000);
    const [mail] = await mailTo(u.email, 'staff_password_reset');
    const token = linkToken(mail!.payload);
    expect(mail!.payload).toMatchObject({
      link: expect.stringMatching(/^\/dashboard\/atur-sandi\//),
    });
    expect(row!.value).toBe(hashToken(token));
    expect(row!.value).not.toContain(token);

    await requestPasswordReset(db(), { email: u.email });
    expect(await tokenRows(u.id)).toHaveLength(1);
    expect(await getReset(db(), token)).toBeNull(); // token lama mati
  });

  it('email tidak dikenal, diundang, atau dinonaktifkan: diam-diam tanpa token dan tanpa email', async () => {
    const owner = await staff('owner');
    const { userId } = await inviteStaff(db(), {
      email: `rcv-inv-${uid()}@uji.example`,
      name: 'Diundang',
      message: '',
      actorId: owner.id,
    });
    const off = await staff();
    await db().update(users).set({ status: 'disabled' }).where(eq(users.id, off.id));
    const ghost = `hantu-${uid()}@uji.example`;

    await expect(requestPasswordReset(db(), { email: ghost })).resolves.toBeUndefined();
    await requestPasswordReset(db(), { email: off.email });
    expect(await mailTo(ghost, 'staff_password_reset')).toHaveLength(0);
    expect(await mailTo(off.email, 'staff_password_reset')).toHaveLength(0);
    expect(await tokenRows(off.id)).toHaveLength(0);
    expect(await tokenRows(userId)).toHaveLength(0);
    await expect(requestPasswordReset(db(), { email: '' })).resolves.toBeUndefined();
  });
});

describe('atur ulang kata sandi', () => {
  async function issued(over: { twoFactor?: boolean } = {}) {
    const u = await staff();
    if (over.twoFactor)
      await db().update(users).set({ twoFactorEnabled: true }).where(eq(users.id, u.id));
    await requestPasswordReset(db(), { email: u.email });
    const [mail] = await mailTo(u.email, 'staff_password_reset');
    return { ...u, token: linkToken(mail!.payload) };
  }

  it('mengganti sandi, mencabut semua sesi, menghabiskan token; sandi lama gagal, baru berhasil; audit tanpa email', async () => {
    const u = await issued();
    const login = await signInStaff(req(), { email: u.email, password: PASSWORD }, ip());
    expect(login.ok).toBe(true);
    expect(await db().select().from(sessions).where(eq(sessions.userId, u.id))).not.toHaveLength(0);

    await resetPassword(db(), { token: u.token, password: NEW_PASSWORD });

    expect(await db().select().from(sessions).where(eq(sessions.userId, u.id))).toHaveLength(0);
    expect(await tokenRows(u.id)).toHaveLength(0);
    expect((await signInStaff(req(), { email: u.email, password: PASSWORD }, ip())).ok).toBe(false);
    expect((await signInStaff(req(), { email: u.email, password: NEW_PASSWORD }, ip())).ok).toBe(
      true,
    );
    const [a] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, u.id), eq(auditLogs.action, 'user.password_reset')));
    expect(a!.actorId).toBe(u.id);
    expect(JSON.stringify(a)).not.toContain(u.email);
    // Token sekali pakai.
    expect(code(await fail(resetPassword(db(), { token: u.token, password: NEW_PASSWORD })))).toBe(
      'invite_invalid',
    );
  });

  it('2FA tidak ikut berubah: akun ber-2FA tetap ber-2FA setelah sandi diganti', async () => {
    const u = await issued({ twoFactor: true });
    await resetPassword(db(), { token: u.token, password: NEW_PASSWORD });
    const [row] = await db().select().from(users).where(eq(users.id, u.id));
    expect(row!.twoFactorEnabled).toBe(true);
    // Sandi benar tetapi tetap berhenti di langkah 2FA (belum ada sesi).
    const login = await signInStaff(req(), { email: u.email, password: NEW_PASSWORD }, ip());
    expect(login.ok && login.twoFactor).toBe(true);
  });

  it('token salah, kedaluwarsa, atau akun yang dinonaktifkan ditolak; sandi lemah tidak menghabiskan token', async () => {
    const u = await issued();
    expect(await getReset(db(), 'ngawur')).toBeNull();
    expect(code(await fail(resetPassword(db(), { token: 'ngawur', password: NEW_PASSWORD })))).toBe(
      'invite_invalid',
    );
    expect(code(await fail(resetPassword(db(), { token: u.token, password: 'pendek' })))).toBe(
      'invalid_input',
    );
    expect(code(await fail(resetPassword(db(), { token: u.token, password: u.email })))).toBe(
      'invalid_input',
    );
    expect(await getReset(db(), u.token)).not.toBeNull();

    await db().update(users).set({ status: 'disabled' }).where(eq(users.id, u.id));
    expect(await getReset(db(), u.token)).toBeNull();
    await db().update(users).set({ status: 'active' }).where(eq(users.id, u.id));
    await db()
      .update(verifications)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(verifications.identifier, `staff-reset:${u.id}`));
    expect(code(await fail(resetPassword(db(), { token: u.token, password: NEW_PASSWORD })))).toBe(
      'invite_invalid',
    );
  });

  it('dua permintaan serentak dengan token sama: tepat satu berhasil', async () => {
    const u = await issued();
    const results = await Promise.allSettled([
      resetPassword(db(), { token: u.token, password: NEW_PASSWORD }),
      resetPassword(db(), { token: u.token, password: `${NEW_PASSWORD}-lain` }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('tautan atur ulang oleh Owner dan lewat skrip', () => {
  it('Owner membuat tautan untuk Admin; diri sendiri, Owner lain, dan yang tidak aktif ditolak', async () => {
    const owner = await staff('owner');
    const other = await staff('owner');
    const admin = await staff();
    const { token } = await issueResetLink(db(), { userId: admin.id, actorId: owner.id });
    expect(await getReset(db(), token)).toMatchObject({ userId: admin.id });
    const [a] = await db()
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.entityId, admin.id), eq(auditLogs.action, 'user.password_link_issued')),
      );
    expect(a!.actorId).toBe(owner.id);

    expect(code(await fail(issueResetLink(db(), { userId: owner.id, actorId: owner.id })))).toBe(
      'self',
    );
    expect(code(await fail(issueResetLink(db(), { userId: other.id, actorId: owner.id })))).toBe(
      'owner_protected',
    );
    await db().update(users).set({ status: 'disabled' }).where(eq(users.id, admin.id));
    expect(code(await fail(issueResetLink(db(), { userId: admin.id, actorId: owner.id })))).toBe(
      'invalid_state',
    );
    expect(code(await fail(issueResetLink(db(), { userId: uuidv7(), actorId: owner.id })))).toBe(
      'not_found',
    );
  });

  it('skrip: tautan untuk akun aktif mana pun (termasuk Owner), tidak untuk email tak dikenal', async () => {
    const owner = await staff('owner');
    const { token, userId } = await issueResetLinkCli(db(), { email: owner.email });
    expect(userId).toBe(owner.id);
    await resetPassword(db(), { token, password: NEW_PASSWORD });
    expect(
      (await signInStaff(req(), { email: owner.email, password: NEW_PASSWORD }, ip())).ok,
    ).toBe(true);
    expect(code(await fail(issueResetLinkCli(db(), { email: `x-${uid()}@uji.example` })))).toBe(
      'not_found',
    );
  });
});

describe('reset 2FA oleh Owner', () => {
  async function withTwoFactor() {
    const admin = await staff();
    await db().update(users).set({ twoFactorEnabled: true }).where(eq(users.id, admin.id));
    return admin;
  }

  it('konfirmasi harus tepat; hasilnya 2FA mati, sesi dicabut, audit atas nama Owner', async () => {
    const owner = await staff('owner');
    const admin = await withTwoFactor();
    await db()
      .insert(sessions)
      .values({
        token: `t-${uid()}`,
        userId: admin.id,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    const target = await getTwoFactorResetTarget(db(), { userId: admin.id, actorId: owner.id });
    expect(target.sessions).toBe(1);

    for (const confirm of ['', 'reset', 'RESETT', ' ']) {
      expect(
        code(
          await fail(resetStaffTwoFactor(db(), { userId: admin.id, actorId: owner.id, confirm })),
        ),
      ).toBe('invalid_input');
    }
    expect(
      (await db().select().from(users).where(eq(users.id, admin.id)))[0]!.twoFactorEnabled,
    ).toBe(true);

    await resetStaffTwoFactor(db(), { userId: admin.id, actorId: owner.id, confirm: ' RESET ' });
    const [after] = await db().select().from(users).where(eq(users.id, admin.id));
    expect(after!.twoFactorEnabled).toBe(false);
    expect(await db().select().from(sessions).where(eq(sessions.userId, admin.id))).toHaveLength(0);
    const [a] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, admin.id), eq(auditLogs.action, 'user.2fa_reset')));
    expect(a).toMatchObject({ actorId: owner.id });
    expect(a!.diff).toMatchObject({ after: { via: 'owner' } });
    // Sudah tidak ber-2FA: tidak ada lagi yang direset.
    expect(
      code(
        await fail(
          resetStaffTwoFactor(db(), { userId: admin.id, actorId: owner.id, confirm: 'RESET' }),
        ),
      ),
    ).toBe('invalid_state');
  });

  it('ditolak untuk diri sendiri, Owner, pengguna tidak aktif, dan id tak dikenal', async () => {
    const owner = await staff('owner');
    const other = await staff('owner');
    await db().update(users).set({ twoFactorEnabled: true }).where(eq(users.id, other.id));
    const off = await withTwoFactor();
    await db().update(users).set({ status: 'disabled' }).where(eq(users.id, off.id));
    const r = (userId: string) =>
      fail(resetStaffTwoFactor(db(), { userId, actorId: owner.id, confirm: 'RESET' }));
    expect(
      code(
        await fail(
          resetStaffTwoFactor(db(), { userId: owner.id, actorId: owner.id, confirm: 'RESET' }),
        ),
      ),
    ).toBe('self');
    expect(code(await r(other.id))).toBe('owner_protected');
    expect(code(await r(off.id))).toBe('invalid_state');
    expect(code(await r(uuidv7()))).toBe('not_found');
  });
});

describe('permintaan akses dari layar Masuk', () => {
  const input = (over: Partial<{ name: string; email: string; note: string }> = {}) => ({
    name: 'Calon Staf',
    email: `akses-${uid()}@uji.example`,
    note: '',
    ...over,
  });

  it('parseAccessForm: sah, dirapikan, dan galat per kolom', () => {
    expect(
      parseAccessForm({ nama: ' Dewi ', email: ' DEWI@Uji.Example ', catatan: ' hai ' }),
    ).toEqual({
      ok: true,
      value: { name: 'Dewi', email: 'dewi@uji.example', note: 'hai' },
    });
    const r = parseAccessForm({ nama: 'D', email: 'x', catatan: 'x'.repeat(301) });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.issues).sort()).toEqual(['catatan', 'email', 'nama']);
  });

  it('mencatat permintaan menunggu dan mengabari Owner aktif; permintaan kembar dan email terdaftar diam-diam diabaikan', async () => {
    const owner = await staff('owner');
    const i = input({ note: 'Saya admin baru' });
    expect(await submitAccessRequest(db(), i)).toBe(true);
    const [row] = await db().select().from(accessRequests).where(eq(accessRequests.email, i.email));
    expect(row).toMatchObject({ name: 'Calon Staf', status: 'pending', note: 'Saya admin baru' });
    const [mail] = await mailTo(owner.email, 'staff_access_requested');
    expect(mail!.payload).toMatchObject({ pemohon: 'Calon Staf', link: '/dashboard/pengguna' });

    expect(await submitAccessRequest(db(), i)).toBe(false); // sudah menunggu
    expect(
      await db().select().from(accessRequests).where(eq(accessRequests.email, i.email)),
    ).toHaveLength(1);
    expect(await submitAccessRequest(db(), input({ email: owner.email }))).toBe(false); // sudah terdaftar
    expect(
      await db().select().from(accessRequests).where(eq(accessRequests.email, owner.email)),
    ).toHaveLength(0);
    expect(code(await fail(submitAccessRequest(db(), input({ email: 'salah' }))))).toBe(
      'invalid_input',
    );
  });

  it('daftar menunggu dan hitungan; setuju membuat undangan Admin Operasional yang bisa diterima', async () => {
    const owner = await staff('owner');
    const i = input();
    await submitAccessRequest(db(), i);
    const before = await countPendingAccessRequests(db());
    const row = (await listAccessRequests(db())).find((r) => r.email === i.email)!;
    expect(row.name).toBe('Calon Staf');

    const out = await approveAccessRequest(db(), { id: row.id, actorId: owner.id });
    expect(out.name).toBe('Calon Staf');
    expect(await countPendingAccessRequests(db())).toBe(before - 1);
    const [ar] = await db().select().from(accessRequests).where(eq(accessRequests.id, row.id));
    expect(ar).toMatchObject({ status: 'approved', decidedBy: owner.id });
    const [u] = await db().select().from(users).where(eq(users.email, i.email));
    expect(u).toMatchObject({ role: 'admin_ops', status: 'invited' });

    await acceptInvite(db(), { token: out.token, password: NEW_PASSWORD });
    expect((await signInStaff(req(), { email: i.email, password: NEW_PASSWORD }, ip())).ok).toBe(
      true,
    );

    const [a] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, row.id), eq(auditLogs.action, 'access_request.approved')));
    expect(a!.actorId).toBe(owner.id);
    expect(JSON.stringify(a)).not.toContain(i.email);
    expect(code(await fail(approveAccessRequest(db(), { id: row.id, actorId: owner.id })))).toBe(
      'invalid_state',
    );
  });

  it('tolak menandai permintaan tanpa membuat pengguna; setuju gagal bila email keburu terdaftar dan permintaan tetap menunggu', async () => {
    const owner = await staff('owner');
    const a = input();
    await submitAccessRequest(db(), a);
    const rowA = (await listAccessRequests(db())).find((r) => r.email === a.email)!;
    await rejectAccessRequest(db(), { id: rowA.id, actorId: owner.id });
    expect(
      (await db().select().from(accessRequests).where(eq(accessRequests.id, rowA.id)))[0],
    ).toMatchObject({ status: 'rejected', decidedBy: owner.id });
    expect(await db().select().from(users).where(eq(users.email, a.email))).toHaveLength(0);
    expect(code(await fail(rejectAccessRequest(db(), { id: rowA.id, actorId: owner.id })))).toBe(
      'invalid_state',
    );
    // Setelah ditolak, orang yang sama boleh meminta lagi.
    expect(await submitAccessRequest(db(), a)).toBe(true);

    const b = input();
    await submitAccessRequest(db(), b);
    const rowB = (await listAccessRequests(db())).find((r) => r.email === b.email)!;
    await db()
      .insert(users)
      .values({ email: b.email, name: 'Keburu', role: 'admin_ops', status: 'active' });
    expect(code(await fail(approveAccessRequest(db(), { id: rowB.id, actorId: owner.id })))).toBe(
      'duplicate',
    );
    expect(
      (await db().select().from(accessRequests).where(eq(accessRequests.id, rowB.id)))[0]!.status,
    ).toBe('pending');
    expect(
      code(await fail(approveAccessRequest(db(), { id: 'bukan-uuid', actorId: owner.id }))),
    ).toBe('not_found');
  });
});

describe('pembersihan permintaan akses lama', () => {
  it('menghapus yang menunggu > 30 hari dan yang diputuskan > 90 hari; sisanya tetap', async () => {
    const day = 86_400_000;
    const now = new Date();
    const ago = (d: number) => new Date(now.getTime() - d * day);
    const mk = (
      status: 'pending' | 'approved' | 'rejected',
      created: Date,
      decided: Date | null,
    ) => ({
      id: uuidv7(),
      name: 'Pemohon Lama',
      email: `old-${uid()}@uji.example`,
      status,
      createdAt: created,
      decidedAt: decided,
    });
    const rows = {
      pendingOld: mk('pending', ago(31), null),
      pendingNew: mk('pending', ago(29), null),
      rejectedOld: mk('rejected', ago(120), ago(91)),
      approvedRecent: mk('approved', ago(120), ago(89)),
      rejectedNoDate: mk('rejected', ago(91), null),
    };
    await db().insert(accessRequests).values(Object.values(rows));

    const out = await purgeOldAccessRequests(db(), now);
    expect(out.pending).toBeGreaterThanOrEqual(1);
    expect(out.decided).toBeGreaterThanOrEqual(2);
    const left = new Set(
      (await db().select({ id: accessRequests.id }).from(accessRequests)).map((r) => r.id),
    );
    expect(left.has(rows.pendingOld.id)).toBe(false);
    expect(left.has(rows.rejectedOld.id)).toBe(false);
    expect(left.has(rows.rejectedNoDate.id)).toBe(false);
    expect(left.has(rows.pendingNew.id)).toBe(true);
    expect(left.has(rows.approvedRecent.id)).toBe(true);

    // Idempotent.
    const again = await purgeOldAccessRequests(db(), now);
    expect(again).toEqual({ pending: 0, decided: 0 });
    await db()
      .delete(accessRequests)
      .where(inArray(accessRequests.id, [rows.pendingNew.id, rows.approvedRecent.id]));
  });
});
