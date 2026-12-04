import { and, desc, eq, lte, max, sql } from 'drizzle-orm';
import { BUSINESS } from '../../content/business';
import { getLegalDocument, type LegalDocument } from '../../content/legal';
import { todayInJakarta } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import { can, type Role } from '../../server/auth/permissions';
import type { getDb } from '../../server/db';
import { bookings, legalDocuments, users } from '../../server/db/schema';
import { legalToText, parseLegal, type LegalBody } from './body';

/**
 * Dokumen legal berversi: Syarat dan Ketentuan, Kebijakan Privasi, Pembatalan dan Refund. (Legalitas adalah profil
 * usaha, bukan dokumen yang disetujui pelanggan, jadi tetap statis.)
 *
 * - Versi awal (1) = teks bawaan situs (src/content/legal.ts), dicatat ke database saat dashboard pertama dibuka
 *   (`ensureLegalBaseline`). Sebelum itu situs dan persetujuan booking memakai teks bawaan sebagai versi 1, jadi
 *   isinya sama.
 * - Admin dan Owner menyusun draf (satu per dokumen, nomor versi berikutnya); hanya Owner yang menerbitkan, dengan
 *   catatan perubahan dan tanggal berlaku (hari ini atau nanti).
 * - Versi berlaku = versi terbit tertinggi yang tanggal berlakunya sudah lewat. Booking menyimpan nomor versi yang
 *   disetujui (`bookings.legal_acceptance`), dan setiap versi tetap bisa dibaca di /legal/<slug>?versi=N.
 * - Versi terbit tidak pernah diubah atau dihapus.
 */
type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Executor = Db | Tx;

export const LEGAL_DOCS = {
  terms: { slug: 'syarat-ketentuan', title: 'Syarat dan Ketentuan', short: 'S&K' },
  privacy: { slug: 'kebijakan-privasi', title: 'Kebijakan Privasi', short: 'Privasi' },
  refund: { slug: 'pembatalan-refund', title: 'Pembatalan dan Refund', short: 'Refund' },
} as const;
export type LegalType = keyof typeof LEGAL_DOCS;
export const LEGAL_TYPES = Object.keys(LEGAL_DOCS) as LegalType[];
export const isLegalType = (v: unknown): v is LegalType =>
  typeof v === 'string' && Object.hasOwn(LEGAL_DOCS, v);
export const legalTypeOfSlug = (slug: string): LegalType | null =>
  LEGAL_TYPES.find((t) => LEGAL_DOCS[t].slug === slug) ?? null;

export const CHANGE_NOTE_MIN = 5;
export const CHANGE_NOTE_MAX = 300;
/** Tanggal berlaku paling jauh dari hari terbit. */
export const MAX_EFFECTIVE_DAYS = 90;

export type LegalErrorCode = 'invalid_input' | 'no_draft' | 'forbidden' | 'invalid_state';
export class LegalError extends Error {
  readonly code: LegalErrorCode;
  readonly issues: Record<string, string>;
  constructor(code: LegalErrorCode, message: string, issues: Record<string, string> = {}) {
    super(message);
    this.name = 'LegalError';
    this.code = code;
    this.issues = issues;
  }
}
export const isLegalError = (e: unknown): e is LegalError => e instanceof LegalError;

/** Bingkai halaman dan isi bawaan (versi awal) dari src/content/legal.ts. */
function staticDoc(type: LegalType): LegalDocument {
  const doc = getLegalDocument(LEGAL_DOCS[type].slug);
  if (!doc) throw new Error(`Dokumen bawaan ${type} tidak ada`);
  return doc;
}
export function staticBody(type: LegalType): LegalBody {
  const d = staticDoc(type);
  return { summary: d.summary?.items ?? [], intro: d.intro ?? '', sections: d.sections };
}
const baselineEffective = () => new Date(`${BUSINESS.legal.effectiveIso}T00:00:00+07:00`);

/** Mencatat versi 1 dari teks bawaan bila jenis dokumen itu belum punya versi sama sekali. Aman diulang. */
export async function ensureLegalBaseline(db: Executor) {
  const rows = await db
    .select({ type: legalDocuments.type })
    .from(legalDocuments)
    .groupBy(legalDocuments.type);
  const have = new Set(rows.map((r) => r.type));
  const missing = LEGAL_TYPES.filter((t) => !have.has(t));
  if (missing.length === 0) return 0;
  const inserted = await db
    .insert(legalDocuments)
    .values(
      missing.map((type) => ({
        type,
        version: 1,
        title: LEGAL_DOCS[type].title,
        body: legalToText(staticBody(type)),
        status: 'published' as const,
        effectiveAt: baselineEffective(),
        changeNote: 'Versi awal dari teks bawaan situs.',
      })),
    )
    .onConflictDoNothing()
    .returning({ id: legalDocuments.id });
  return inserted.length;
}

/** Nomor versi yang berlaku sekarang per dokumen; 1 bila belum ada catatan (teks bawaan). */
export async function currentLegalVersions(db: Executor, now = new Date()) {
  const rows = await db
    .select({ type: legalDocuments.type, version: max(legalDocuments.version) })
    .from(legalDocuments)
    .where(and(eq(legalDocuments.status, 'published'), lte(legalDocuments.effectiveAt, now)))
    .groupBy(legalDocuments.type);
  const v = new Map(rows.map((r) => [r.type, Number(r.version)]));
  return {
    terms: v.get('terms') ?? 1,
    privacy: v.get('privacy') ?? 1,
    refund: v.get('refund') ?? 1,
  };
}

// ------------------------------------------------------------------------------------------------
// Tampil di situs

const BULAN = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
/** Date -> "1 Des 2026" (WIB), gaya tanggal di dokumen legal. */
export function legalDate(d: Date): string {
  const [y, m, day] = todayInJakarta(d).split('-').map(Number) as [number, number, number];
  return `${day} ${BULAN[m - 1]} ${y}`;
}
export const versionLabel = (v: number) => `${v}.0`;

export interface LegalHistoryItem {
  version: number;
  effectiveAt: Date;
  changeNote: string | null;
  current: boolean;
  upcoming: boolean;
}
export interface PublicLegal {
  doc: LegalDocument;
  version: number;
  current: boolean;
  /** Versi ini belum berlaku (dibuka lewat ?versi=). */
  upcoming: boolean;
  /** Versi terjadwal berikutnya, bila ada (untuk pemberitahuan di versi berlaku). */
  next: { version: number; effectiveAt: Date } | null;
  currentVersion: number;
  history: LegalHistoryItem[];
}

/**
 * Dokumen untuk /legal/<slug>: versi berlaku, atau versi tertentu (`version`) bila diminta. Tanpa catatan di
 * database: teks bawaan sebagai versi 1. Null bila versi yang diminta tidak ada.
 */
export async function publicLegal(
  db: Executor,
  type: LegalType,
  opts: { version?: number; now?: Date } = {},
): Promise<PublicLegal | null> {
  const now = opts.now ?? new Date();
  const shell = staticDoc(type);
  const rows = await db
    .select({
      version: legalDocuments.version,
      body: legalDocuments.body,
      effectiveAt: legalDocuments.effectiveAt,
      changeNote: legalDocuments.changeNote,
      updatedAt: legalDocuments.updatedAt,
    })
    .from(legalDocuments)
    .where(and(eq(legalDocuments.type, type), eq(legalDocuments.status, 'published')))
    .orderBy(desc(legalDocuments.version));

  if (rows.length === 0) {
    if (opts.version !== undefined && opts.version !== 1) return null;
    return {
      doc: { ...shell, version: versionLabel(1) },
      version: 1,
      current: true,
      upcoming: false,
      next: null,
      currentVersion: 1,
      history: [],
    };
  }
  const live = rows.filter((r) => r.effectiveAt! <= now);
  const currentVersion = live[0]?.version ?? rows[rows.length - 1]!.version;
  const nextRow = rows.filter((r) => r.effectiveAt! > now).at(-1) ?? null;
  const row =
    opts.version === undefined
      ? rows.find((r) => r.version === currentVersion)
      : rows.find((r) => r.version === opts.version);
  if (!row) return null;
  const body = parseLegal(row.body);
  return {
    doc: {
      ...shell,
      version: versionLabel(row.version),
      effectiveDate: legalDate(row.effectiveAt!),
      updatedAt: undefined,
      summary:
        shell.summary && body.summary.length
          ? { ...shell.summary, items: body.summary }
          : undefined,
      intro: body.intro || undefined,
      sections: body.sections,
      // Catatan "draf untuk ditinjau" di teks bawaan tidak berlaku untuk versi yang sudah diterbitkan.
      note: undefined,
    },
    version: row.version,
    current: row.version === currentVersion,
    upcoming: row.effectiveAt! > now,
    next: nextRow ? { version: nextRow.version, effectiveAt: nextRow.effectiveAt! } : null,
    currentVersion,
    history: rows.map((r) => ({
      version: r.version,
      effectiveAt: r.effectiveAt!,
      changeNote: r.changeNote,
      current: r.version === currentVersion,
      upcoming: r.effectiveAt! > now,
    })),
  };
}

// ------------------------------------------------------------------------------------------------
// Dashboard

/** Ringkasan per dokumen untuk daftar: versi berlaku, versi terjadwal, dan draf. */
export async function legalOverview(db: Executor, now = new Date()) {
  const rows = await db
    .select({
      type: legalDocuments.type,
      version: legalDocuments.version,
      status: legalDocuments.status,
      effectiveAt: legalDocuments.effectiveAt,
      updatedAt: legalDocuments.updatedAt,
    })
    .from(legalDocuments)
    .orderBy(desc(legalDocuments.version));
  return LEGAL_TYPES.map((type) => {
    const mine = rows.filter((r) => r.type === type);
    const published = mine.filter((r) => r.status === 'published');
    const current = published.find((r) => r.effectiveAt! <= now) ?? null;
    const upcoming = published.filter((r) => r.effectiveAt! > now).at(-1) ?? null;
    const draft = mine.find((r) => r.status === 'draft') ?? null;
    return { type, ...LEGAL_DOCS[type], current, upcoming, draft };
  });
}

/** Halaman satu dokumen: draf (bila ada), versi berlaku, dan riwayat dengan jumlah booking yang menyetujuinya. */
export async function legalDetail(db: Executor, type: LegalType, now = new Date()) {
  const rows = await db
    .select({
      id: legalDocuments.id,
      version: legalDocuments.version,
      status: legalDocuments.status,
      body: legalDocuments.body,
      effectiveAt: legalDocuments.effectiveAt,
      changeNote: legalDocuments.changeNote,
      updatedAt: legalDocuments.updatedAt,
      publishedByName: users.name,
      publishedBy: legalDocuments.publishedBy,
    })
    .from(legalDocuments)
    .leftJoin(users, eq(users.id, legalDocuments.publishedBy))
    .where(eq(legalDocuments.type, type))
    .orderBy(desc(legalDocuments.version));
  const accepted = await db
    .select({
      version: sql<number>`(${bookings.legalAcceptance}->>${type})::int`,
      n: sql<number>`count(*)::int`,
    })
    .from(bookings)
    .where(sql`${bookings.legalAcceptance} ? ${type}`)
    .groupBy(sql`1`);
  const acceptedBy = new Map(accepted.map((a) => [Number(a.version), Number(a.n)]));
  const draftRow = rows.find((r) => r.status === 'draft') ?? null;
  const published = rows.filter((r) => r.status === 'published');
  const current = published.find((r) => r.effectiveAt! <= now) ?? null;
  return {
    type,
    ...LEGAL_DOCS[type],
    draft: draftRow,
    current,
    nextVersion: (rows[0]?.version ?? 0) + 1,
    latestEffectiveAt: published[0]?.effectiveAt ?? null,
    history: published.map((r) => ({
      version: r.version,
      effectiveAt: r.effectiveAt!,
      changeNote: r.changeNote,
      publishedByName: r.publishedBy
        ? (r.publishedByName ?? 'Staf yang sudah dihapus')
        : 'Teks bawaan situs',
      current: r.version === current?.version,
      upcoming: r.effectiveAt! > now,
      bookings: acceptedBy.get(r.version) ?? 0,
    })),
  };
}

const lockType = (tx: Tx, type: LegalType) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`legal:${type}`}))`);

/** Teks untuk form: draf bila ada, bila tidak isi versi berlaku (atau teks bawaan). */
export async function editableText(db: Executor, type: LegalType, now = new Date()) {
  const d = await legalDetail(db, type, now);
  if (d.draft) return d.draft.body;
  const latest = await db
    .select({ body: legalDocuments.body })
    .from(legalDocuments)
    .where(and(eq(legalDocuments.type, type), eq(legalDocuments.status, 'published')))
    .orderBy(desc(legalDocuments.version))
    .limit(1);
  return latest[0]?.body ?? legalToText(staticBody(type));
}

/** Menyimpan draf (membuat draf versi berikutnya bila belum ada). Isi harus terurai tanpa galat. */
export async function saveLegalDraft(
  db: Db,
  args: { type: LegalType; actorId: string; text: string; now?: Date },
) {
  const now = args.now ?? new Date();
  const parsed = parseLegal(args.text);
  if (parsed.errors.length) {
    throw new LegalError('invalid_input', 'Isi belum valid', {
      isi: parsed.errors.slice(0, 6).join(' '),
    });
  }
  const body = legalToText(parsed);
  return db.transaction(async (tx) => {
    await lockType(tx, args.type);
    await ensureLegalBaseline(tx);
    const [draft] = await tx
      .select({ id: legalDocuments.id, version: legalDocuments.version, body: legalDocuments.body })
      .from(legalDocuments)
      .where(and(eq(legalDocuments.type, args.type), eq(legalDocuments.status, 'draft')))
      .limit(1);
    let version: number;
    let id: string;
    if (draft) {
      if (draft.body === body) return { id: draft.id, version: draft.version, changed: false };
      await tx
        .update(legalDocuments)
        .set({ body, updatedAt: now })
        .where(eq(legalDocuments.id, draft.id));
      ({ version, id } = draft);
    } else {
      const [top] = await tx
        .select({ v: max(legalDocuments.version) })
        .from(legalDocuments)
        .where(eq(legalDocuments.type, args.type));
      version = Number(top?.v ?? 0) + 1;
      const [row] = await tx
        .insert(legalDocuments)
        .values({
          type: args.type,
          version,
          title: LEGAL_DOCS[args.type].title,
          body,
          status: 'draft',
          createdBy: args.actorId,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: legalDocuments.id });
      id = row!.id;
    }
    await writeAudit(tx, {
      actorId: args.actorId,
      action: 'legal.draft_saved',
      entity: 'legal_document',
      entityId: id,
      after: { type: args.type, version },
    });
    return { id, version, changed: true };
  });
}

/** Membuang draf (belum pernah dipakai booking mana pun). */
export async function discardLegalDraft(db: Db, args: { type: LegalType; actorId: string }) {
  return db.transaction(async (tx) => {
    await lockType(tx, args.type);
    const [draft] = await tx
      .delete(legalDocuments)
      .where(and(eq(legalDocuments.type, args.type), eq(legalDocuments.status, 'draft')))
      .returning({ id: legalDocuments.id, version: legalDocuments.version });
    if (!draft) throw new LegalError('no_draft', 'Tidak ada draf');
    await writeAudit(tx, {
      actorId: args.actorId,
      action: 'legal.draft_discarded',
      entity: 'legal_document',
      entityId: draft.id,
      before: { type: args.type, version: draft.version },
    });
  });
}

/**
 * Menerbitkan draf (hanya Owner). `effectiveDate` = "YYYY-MM-DD" WIB atau kosong (berlaku sekarang); tidak boleh
 * lewat, paling jauh `MAX_EFFECTIVE_DAYS` hari, dan tidak boleh mendahului versi terbit sebelumnya (urutan versi =
 * urutan berlaku).
 */
export async function publishLegalDraft(
  db: Db,
  args: {
    type: LegalType;
    actorId: string;
    role: Role;
    changeNote: string;
    effectiveDate?: string | null;
    now?: Date;
  },
) {
  const now = args.now ?? new Date();
  if (!can(args.role, 'legal.terbit'))
    throw new LegalError('forbidden', 'Hanya Owner yang menerbitkan');
  const issues: Record<string, string> = {};
  const note = args.changeNote.replace(/\s+/g, ' ').trim();
  if (note.length < CHANGE_NOTE_MIN)
    issues.catatan = 'Tulis singkat apa yang berubah di versi ini.';
  else if (note.length > CHANGE_NOTE_MAX) issues.catatan = `Maksimal ${CHANGE_NOTE_MAX} karakter.`;

  const today = todayInJakarta(now);
  let effectiveAt = now;
  const date = (args.effectiveDate ?? '').trim();
  if (date && date !== today) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00+07:00`) : null;
    const limit = new Date(`${today}T00:00:00+07:00`);
    limit.setUTCDate(limit.getUTCDate() + MAX_EFFECTIVE_DAYS);
    if (!d || Number.isNaN(d.getTime()) || todayInJakarta(d) !== date)
      issues.berlaku = 'Tanggal berlaku belum benar.';
    else if (date < today) issues.berlaku = 'Tanggal berlaku tidak boleh lewat.';
    else if (d > limit) issues.berlaku = `Paling jauh ${MAX_EFFECTIVE_DAYS} hari dari hari ini.`;
    else effectiveAt = d;
  }
  if (Object.keys(issues).length)
    throw new LegalError('invalid_input', 'Isian belum valid', issues);

  return db.transaction(async (tx) => {
    await lockType(tx, args.type);
    await ensureLegalBaseline(tx);
    const [draft] = await tx
      .select({ id: legalDocuments.id, version: legalDocuments.version, body: legalDocuments.body })
      .from(legalDocuments)
      .where(and(eq(legalDocuments.type, args.type), eq(legalDocuments.status, 'draft')))
      .limit(1);
    if (!draft) throw new LegalError('no_draft', 'Tidak ada draf untuk diterbitkan');
    if (parseLegal(draft.body).errors.length) {
      throw new LegalError('invalid_input', 'Draf belum valid', {
        isi: 'Perbaiki isi draf sebelum menerbitkan.',
      });
    }
    const [latest] = await tx
      .select({ effectiveAt: legalDocuments.effectiveAt })
      .from(legalDocuments)
      .where(and(eq(legalDocuments.type, args.type), eq(legalDocuments.status, 'published')))
      .orderBy(desc(legalDocuments.version))
      .limit(1);
    if (latest?.effectiveAt && effectiveAt < latest.effectiveAt) {
      throw new LegalError('invalid_input', 'Tanggal berlaku mendahului versi sebelumnya', {
        berlaku: `Versi sebelumnya baru berlaku ${legalDate(latest.effectiveAt)}. Pilih tanggal yang sama atau sesudahnya.`,
      });
    }
    await tx
      .update(legalDocuments)
      .set({
        status: 'published',
        effectiveAt,
        publishedBy: args.actorId,
        changeNote: note,
        updatedAt: now,
      })
      .where(eq(legalDocuments.id, draft.id));
    await writeAudit(tx, {
      actorId: args.actorId,
      action: 'legal.published',
      entity: 'legal_document',
      entityId: draft.id,
      after: { type: args.type, version: draft.version, effectiveAt: effectiveAt.toISOString() },
    });
    return { version: draft.version, effectiveAt };
  });
}

/** Isi draf sebagai dokumen lengkap (pratinjau dashboard); null bila tidak ada draf. */
export async function draftPreview(db: Executor, type: LegalType) {
  const [draft] = await db
    .select({
      version: legalDocuments.version,
      body: legalDocuments.body,
      updatedAt: legalDocuments.updatedAt,
    })
    .from(legalDocuments)
    .where(and(eq(legalDocuments.type, type), eq(legalDocuments.status, 'draft')))
    .limit(1);
  if (!draft) return null;
  const shell = staticDoc(type);
  const body = parseLegal(draft.body);
  const doc: LegalDocument = {
    ...shell,
    version: versionLabel(draft.version),
    effectiveDate: undefined,
    updatedAt: undefined,
    summary:
      shell.summary && body.summary.length ? { ...shell.summary, items: body.summary } : undefined,
    intro: body.intro || undefined,
    sections: body.sections,
    note: undefined,
  };
  return { version: draft.version, doc };
}
