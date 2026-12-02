import { desc, sql } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import { cancellationPolicies } from '../../server/db/schema';
import {
  DEFAULT_TIERS,
  parseTiers,
  refundAmountFor,
  type CancelTier,
} from '../booking/cancel-policy';

type Db = ReturnType<typeof getDb>;

/**
 * Editor kebijakan batal (Pengaturan, hanya Owner; izin dicek pemanggil). Owner mengisi baris "mulai dari H-sekian
 * hari sebelum berangkat" dan persen refund; batas atas tiap tingkat DITURUNKAN server dari baris berikutnya,
 * jadi celah dan tumpang tindih tidak mungkin. Menyimpan = menerbitkan VERSI BARU (baris baru); booking yang
 * sudah dibuat tetap memakai versi yang tercatat saat itu, hanya booking baru yang memakai versi terbaru.
 */
export const MAX_TIERS = 6;
export const MAX_DAYS = 365;

export interface PolicyRow {
  fromDays: string;
  percent: string;
}

export interface PolicyErrors {
  form?: string;
  rows?: Record<number, string>;
}

export type PolicyParse =
  | { ok: true; tiers: CancelTier[]; rows: PolicyRow[] }
  | { ok: false; rows: PolicyRow[]; errors: PolicyErrors };

const NUM = /^\d{1,3}$/;

/** Membaca form (`dari[]`, `persen[]`); baris yang kosong seluruhnya diabaikan. Tidak melempar. */
export function parsePolicyForm(form: FormData): PolicyParse {
  const dari = form.getAll('dari').map((v) => (typeof v === 'string' ? v.trim() : ''));
  const persen = form.getAll('persen').map((v) => (typeof v === 'string' ? v.trim() : ''));
  const count = Math.min(MAX_TIERS, Math.max(dari.length, persen.length));
  const rows: PolicyRow[] = Array.from({ length: count }, (_, i) => ({
    fromDays: dari[i] ?? '',
    percent: persen[i] ?? '',
  }));

  const errors: PolicyErrors = {};
  const rowErr: Record<number, string> = {};
  const used: { i: number; fromDays: number; percent: number }[] = [];
  rows.forEach((r, i) => {
    if (!r.fromDays && !r.percent) return;
    if (!NUM.test(r.fromDays) || Number(r.fromDays) > MAX_DAYS) {
      rowErr[i] = `Hari harus bilangan bulat 0 sampai ${MAX_DAYS}.`;
      return;
    }
    if (!NUM.test(r.percent) || Number(r.percent) > 100) {
      rowErr[i] = 'Persen refund harus bilangan bulat 0 sampai 100.';
      return;
    }
    used.push({ i, fromDays: Number(r.fromDays), percent: Number(r.percent) });
  });

  const seen = new Map<number, number>();
  for (const u of used) {
    if (seen.has(u.fromDays)) rowErr[u.i] = `Hari ${u.fromDays} sudah dipakai di baris lain.`;
    else seen.set(u.fromDays, u.i);
  }

  if (Object.keys(rowErr).length === 0) {
    if (used.length === 0) errors.form = 'Isi minimal satu tingkat.';
    else if (!seen.has(0))
      errors.form =
        'Harus ada tingkat yang mulai dari 0 hari, supaya pembatalan mendekati hari berangkat tetap punya aturan.';
    else {
      // Makin dekat hari berangkat, refund tidak boleh naik.
      const asc = [...used].sort((a, b) => a.fromDays - b.fromDays);
      for (let k = 1; k < asc.length; k++) {
        const prev = asc[k - 1]!;
        const cur = asc[k]!;
        if (cur.percent < prev.percent) {
          rowErr[cur.i] =
            `Refund H-${cur.fromDays} (${cur.percent}%) tidak boleh lebih kecil dari refund yang lebih dekat berangkat (H-${prev.fromDays}: ${prev.percent}%).`;
          break;
        }
      }
    }
  }

  if (errors.form || Object.keys(rowErr).length > 0) {
    if (Object.keys(rowErr).length > 0) errors.rows = rowErr;
    return { ok: false, rows, errors };
  }

  // Terbesar dulu, seperti DEFAULT_TIERS; batas atas = fromDays tingkat di atasnya − 1, tingkat teratas tanpa batas.
  const desc_ = [...used].sort((a, b) => b.fromDays - a.fromDays);
  const tiers: CancelTier[] = desc_.map((u, k) => ({
    fromDays: u.fromDays,
    toDays: k === 0 ? null : desc_[k - 1]!.fromDays - 1,
    refundPercent: u.percent,
  }));
  return { ok: true, tiers, rows };
}

/** Tingkatan menjadi baris isian form (untuk menampilkan nilai tersimpan). */
export function rowsFromTiers(tiers: readonly CancelTier[]): PolicyRow[] {
  return tiers.map((t) => ({ fromDays: String(t.fromDays), percent: String(t.refundPercent) }));
}

export interface CurrentPolicy {
  id: string | null;
  version: number | null;
  tiers: CancelTier[];
  /** `tersimpan` = baris di database; `bawaan` = angka usulan (belum pernah ditetapkan Owner). */
  source: 'tersimpan' | 'bawaan';
  updatedAt: Date | null;
}

export async function getCurrentPolicy(db: Db): Promise<CurrentPolicy> {
  const [row] = await db
    .select()
    .from(cancellationPolicies)
    .orderBy(desc(cancellationPolicies.version))
    .limit(1);
  const tiers = parseTiers(row?.tiers);
  if (row && tiers.length > 0) {
    return {
      id: row.id,
      version: row.version,
      tiers,
      source: 'tersimpan',
      updatedAt: row.updatedAt,
    };
  }
  return { id: null, version: null, tiers: [...DEFAULT_TIERS], source: 'bawaan', updatedAt: null };
}

const sameTiers = (a: readonly CancelTier[], b: readonly CancelTier[]) =>
  JSON.stringify(a) === JSON.stringify(b);

export interface PublishInput {
  actorId: string;
  tiers: CancelTier[];
  ip?: string | null;
}

/** Menerbitkan versi baru. `unchanged` bila tingkatannya sama persis dengan versi tersimpan terbaru. */
export async function publishCancellationPolicy(
  db: Db,
  input: PublishInput,
): Promise<{ changed: boolean; version: number }> {
  return db.transaction(async (tx) => {
    // Serialkan penerbitan agar dua Owner/tab tidak mendapat nomor versi yang sama.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('cancellation_policies'))`);
    const [latest] = await tx
      .select()
      .from(cancellationPolicies)
      .orderBy(desc(cancellationPolicies.version))
      .limit(1);
    const prev = parseTiers(latest?.tiers);
    if (latest && sameTiers(prev, input.tiers)) return { changed: false, version: latest.version };
    const version = (latest?.version ?? 0) + 1;
    const [created] = await tx
      .insert(cancellationPolicies)
      .values({ name: `Kebijakan batal v${version}`, tiers: input.tiers, version })
      .returning({ id: cancellationPolicies.id });
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'policy.published',
      entity: 'cancellation_policy',
      entityId: created!.id,
      before: { version: latest?.version ?? null, tiers: prev.length > 0 ? prev : DEFAULT_TIERS },
      after: { version, tiers: input.tiers },
      ip: input.ip,
    });
    return { changed: true, version };
  });
}

/** Contoh nominal refund per tingkat untuk jumlah terbayar tertentu (hanya untuk ditampilkan). */
export function exampleRefunds(tiers: readonly CancelTier[], paid: number) {
  return [...tiers]
    .sort((a, b) => b.fromDays - a.fromDays)
    .map((t) => ({ tier: t, amount: refundAmountFor(paid, t.refundPercent) }));
}
