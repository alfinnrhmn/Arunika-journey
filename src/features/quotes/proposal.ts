import { and, asc, desc, eq, inArray, lte } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { proposals, quoteRequests } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import type {
  ProposalContent,
  ProposalDay,
  ProposalRow,
  ProposalView,
  QuoteRequestRow,
} from '../../content/private-proposal';
import { hashToken, newToken } from '../booking/draft';
import { currentLegalVersions, latestCancellationPolicyId } from '../booking/legal';
import { getBookingSettings } from '../booking/settings';
import { dpFor } from '../pricing/pricing';
import { QuoteError } from './errors';
import { isRequestCode } from './http';
import {
  addDaysIso,
  LIMITS,
  proposalShape,
  sendIssues,
  validateDraft,
  validUntilDate,
  type ProposalInput,
} from './proposal-schemas';
import { jakartaToday } from './schemas';

/**
 * Proposal Private Trip: susun (admin), kirim, lihat dengan token (pelanggan), setujui, minta revisi, kedaluwarsa.
 *
 * Aturan inti:
 *  - Harga final diisi admin dan tidak pernah dihitung otomatis; DP dihitung server dengan rumus bersama
 *    (`dpFor`) dari Pengaturan `dp_percent`. Nilai dari klien tidak dipercaya.
 *  - Setiap aksi: satu transaksi, baris permintaan dan proposal dikunci (FOR UPDATE), satu baris audit.
 *  - Akses pelanggan hanya lewat token acak 256-bit (hanya hash yang tersimpan). Mengirim versi baru atau
 *    memverifikasi lewat Cek Status menerbitkan token baru dan MENCABUT yang lama.
 *  - Versi lama yang pernah dilihat pelanggan menjadi `superseded` dan tokennya dicabut saat versi baru dikirim.
 */
type Db = ReturnType<typeof getDb>;
type ProposalStatus = (typeof proposals.$inferSelect)['status'];
type ProposalRecord = typeof proposals.$inferSelect;

/** Status yang boleh dilihat pelanggan lewat tautan proposal. */
const VISIBLE: ProposalStatus[] = ['sent', 'approved', 'rejected'];

// ------------------------------------------------------------------------------------------------
// Pemetaan baris <-> input
// ------------------------------------------------------------------------------------------------

const storedContent = proposalShape.pick({
  title: true,
  titleEm: true,
  destinationNote: true,
  paceNote: true,
  stays: true,
  priceLines: true,
  priceBasis: true,
  customerNote: true,
  settlementNote: true,
});

function storedDays(raw: unknown): ProposalInput['itinerary'] {
  const parsed = proposalShape.shape.itinerary.safeParse(raw);
  return parsed.success ? parsed.data : [];
}
function storedFacilities(raw: unknown, kind: 'included' | 'excluded'): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (x): x is { kind: string; text: string } =>
        !!x && typeof x === 'object' && (x as { kind?: unknown }).kind === kind,
    )
    .map((x) => String(x.text ?? ''))
    .filter(Boolean);
}

/** Baris database menjadi input form/validasi (nilai yang rusak jatuh ke bawaan, bukan galat). */
export function rowToInput(row: ProposalRecord): ProposalInput {
  const content = storedContent.safeParse(row.content);
  const c = content.success ? content.data : storedContent.parse({});
  return {
    ...c,
    itinerary: storedDays(row.itinerary),
    included: storedFacilities(row.inclusions, 'included'),
    excluded: storedFacilities(row.inclusions, 'excluded'),
    priceTotal: row.priceTotal,
    validUntil: jakartaToday(row.validUntil),
  };
}

/** Persetujuan pelanggan (versi legal + kebijakan batal) yang dibekukan saat proposal disetujui; null untuk data lama. */
export function frozenAcceptance(content: unknown): {
  terms: number;
  privacy: number;
  refund: number;
  cancellationPolicyId: string | null;
  acceptedAt: string;
} | null {
  const a = (content as { acceptance?: Record<string, unknown> } | null)?.acceptance;
  if (!a) return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);
  const terms = n(a.terms);
  const privacy = n(a.privacy);
  const refund = n(a.refund);
  if (!terms || !privacy || !refund || typeof a.acceptedAt !== 'string') return null;
  const id = typeof a.cancellationPolicyId === 'string' ? a.cancellationPolicyId : null;
  return { terms, privacy, refund, cancellationPolicyId: id, acceptedAt: a.acceptedAt };
}

/** Persentase DP yang dibekukan saat proposal dikirim; null untuk draf atau data lama (pakai Pengaturan). */
export function frozenDpPercent(content: unknown): number | null {
  const v = (content as { dpPercent?: unknown } | null)?.dpPercent;
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100 ? v : null;
}

function inputToColumns(input: ProposalInput, startDate: string | null, now: Date) {
  const validUntil = input.validUntil || addDaysIso(jakartaToday(now), LIMITS.defaultValidDays);
  const itinerary: ProposalDay[] = input.itinerary.map((d, i) => ({
    dayNo: i + 1,
    date: startDate ? addDaysIso(startDate, i) : '',
    title: d.title,
    items: d.items,
  }));
  return {
    itinerary,
    inclusions: [
      ...input.included.map((text) => ({ kind: 'included', text })),
      ...input.excluded.map((text) => ({ kind: 'excluded', text })),
    ],
    content: {
      title: input.title,
      titleEm: input.titleEm,
      destinationNote: input.destinationNote,
      paceNote: input.paceNote,
      stays: input.stays,
      priceLines: input.priceLines,
      priceBasis: input.priceBasis,
      customerNote: input.customerNote,
      settlementNote: input.settlementNote,
    },
    priceTotal: input.priceTotal,
    validUntil: validUntilDate(validUntil),
  };
}

/** Bawaan form untuk permintaan yang belum punya draf: judul dari tujuan, satu hari kosong per hari perjalanan. */
export function defaultProposalInput(
  request: { destination: string | null; durationDays: number | null },
  now: Date = new Date(),
): ProposalInput {
  const place = request.destination?.trim();
  const days = Math.min(Math.max(request.durationDays ?? 1, 1), LIMITS.days);
  return proposalShape.parse({
    title: place ? `Proposal perjalanan ${place} untuk` : 'Proposal perjalanan untuk',
    titleEm: 'Anda',
    itinerary: Array.from({ length: days }, () => ({ title: '', items: [] })),
    validUntil: addDaysIso(jakartaToday(now), LIMITS.defaultValidDays),
  });
}

// ------------------------------------------------------------------------------------------------
// Sisi dashboard
// ------------------------------------------------------------------------------------------------

export interface ProposalVersion {
  id: string;
  version: number;
  status: ProposalStatus;
  priceTotal: number;
  validUntil: Date;
  sentAt: Date | null;
  approvedAt: Date | null;
  revisionNote: string | null;
}

export async function listProposalVersions(db: Executor, requestId: string) {
  const rows = await db
    .select({
      id: proposals.id,
      version: proposals.version,
      status: proposals.status,
      priceTotal: proposals.priceTotal,
      validUntil: proposals.validUntil,
      sentAt: proposals.sentAt,
      approvedAt: proposals.approvedAt,
      revisionNote: proposals.revisionNote,
    })
    .from(proposals)
    .where(eq(proposals.quoteRequestId, requestId))
    .orderBy(desc(proposals.version));
  return rows satisfies ProposalVersion[];
}

/** Draf terbaru (bila ada) sebagai input form. */
export async function loadDraftInput(db: Executor, requestId: string) {
  const [row] = await db
    .select()
    .from(proposals)
    .where(and(eq(proposals.quoteRequestId, requestId), eq(proposals.status, 'draft')))
    .orderBy(desc(proposals.version))
    .limit(1);
  return row ? { id: row.id, version: row.version, input: rowToInput(row) } : null;
}

/**
 * Titik awal form penyusun: draf tersimpan bila ada; bila tidak, ISI versi terakhir yang pernah dikirim sebagai
 * versi berikutnya (revisi tidak mulai dari kosong), dengan masa berlaku diatur ulang ke bawaan. Null bila belum
 * ada versi sama sekali (form memakai `defaultProposalInput`).
 */
export async function loadComposerBase(db: Executor, requestId: string, now: Date = new Date()) {
  const [row] = await db
    .select()
    .from(proposals)
    .where(eq(proposals.quoteRequestId, requestId))
    .orderBy(desc(proposals.version))
    .limit(1);
  if (!row) return null;
  const input = rowToInput(row);
  if (row.status === 'draft') return { version: row.version, isDraft: true, basedOn: null, input };
  return {
    version: row.version + 1,
    isDraft: false,
    basedOn: row.version,
    input: { ...input, validUntil: addDaysIso(jakartaToday(now), LIMITS.defaultValidDays) },
  };
}

/** Persentase DP yang berlaku (Pengaturan), untuk pratinjau di form. Angka resmi dihitung lagi saat dilihat. */
export async function currentDpPercent(db: Executor): Promise<number> {
  return (await getBookingSettings(db)).dpPercent;
}

const notFound = () => new QuoteError('request_not_found', 'Permintaan tidak ditemukan');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function lockRequest(tx: Executor, id: string) {
  if (!UUID.test(id)) return null;
  const [row] = await tx
    .select({
      id: quoteRequests.id,
      code: quoteRequests.code,
      status: quoteRequests.status,
      contactName: quoteRequests.contactName,
      contactEmail: quoteRequests.contactEmail,
      startDate: quoteRequests.startDate,
    })
    .from(quoteRequests)
    .where(eq(quoteRequests.id, id))
    .for('update');
  return row ?? null;
}

/**
 * Menyimpan draf proposal. Hanya untuk permintaan berstatus Menyusun proposal atau Revisi diminta. Bila draf
 * ada, ia diperbarui; bila tidak, dibuat versi berikutnya (revisi pelanggan membuat versi baru dan permintaan
 * kembali ke Menyusun proposal). Validasi draf longgar; `ready` memberi tahu apakah sudah layak dikirim.
 *
 * Galat bertipe: invalid_proposal (bentuk salah), request_not_found, invalid_state.
 */
export async function saveProposalDraft(
  db: Db,
  input: { requestId: string; actorId: string; raw: unknown },
  now: Date = new Date(),
) {
  const checked = validateDraft(input.raw);
  if (!checked.ok) {
    throw new QuoteError('invalid_proposal', 'Isian proposal belum valid', {
      issues: checked.issues,
    });
  }
  const value = checked.value;

  return db.transaction(async (tx) => {
    const req = await lockRequest(tx, input.requestId);
    if (!req) throw notFound();
    if (req.status !== 'in_progress' && req.status !== 'revision_requested') {
      throw new QuoteError(
        'invalid_state',
        'Status permintaan tidak mengizinkan menyusun proposal',
        {
          status: req.status,
        },
      );
    }
    const [latest] = await tx
      .select()
      .from(proposals)
      .where(eq(proposals.quoteRequestId, req.id))
      .orderBy(desc(proposals.version))
      .limit(1)
      .for('update');

    const columns = inputToColumns(value, req.startDate, now);
    let proposalId: string;
    let version: number;
    if (latest && latest.status === 'draft') {
      await tx.update(proposals).set(columns).where(eq(proposals.id, latest.id));
      proposalId = latest.id;
      version = latest.version;
    } else {
      version = (latest?.version ?? 0) + 1;
      const [created] = await tx
        .insert(proposals)
        .values({ quoteRequestId: req.id, version, status: 'draft', ...columns })
        .returning({ id: proposals.id });
      proposalId = created!.id;
    }
    if (req.status === 'revision_requested') {
      await tx
        .update(quoteRequests)
        .set({ status: 'in_progress' })
        .where(eq(quoteRequests.id, req.id));
    }
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'proposal.draft_saved',
      entity: 'quote_request',
      entityId: req.id,
      after: { version },
    });
    const missing = sendIssues({ ...value, validUntil: value.validUntil }, now);
    return { proposalId, version, ready: Object.keys(missing).length === 0, issues: missing };
  });
}

/**
 * Mengirim draf ke pelanggan: validasi KETAT dari data tersimpan, versi lama yang pernah terkirim menjadi
 * `superseded` (token dicabut), draf ini menjadi `sent` dengan token akses baru, permintaan menjadi Proposal
 * terkirim, dan email tautan diantrekan. Token mentah hanya ada di payload outbox (untuk email) dan di nilai
 * kembalian; yang tersimpan di tabel proposal hanya hash-nya. Pengirim email sebaiknya membersihkan payload
 * setelah terkirim.
 *
 * Galat bertipe: invalid_proposal (kurang lengkap, `detail.issues`), request_not_found, invalid_state.
 */
export async function sendProposal(
  db: Db,
  input: { requestId: string; actorId: string },
  now: Date = new Date(),
) {
  return db.transaction(async (tx) => {
    const req = await lockRequest(tx, input.requestId);
    if (!req) throw notFound();
    if (req.status !== 'in_progress') {
      throw new QuoteError(
        'invalid_state',
        'Proposal hanya dikirim dari status Menyusun proposal',
        {
          status: req.status,
        },
      );
    }
    const [draft] = await tx
      .select()
      .from(proposals)
      .where(and(eq(proposals.quoteRequestId, req.id), eq(proposals.status, 'draft')))
      .orderBy(desc(proposals.version))
      .limit(1)
      .for('update');
    if (!draft) throw new QuoteError('invalid_state', 'Belum ada draf proposal untuk dikirim');

    const issues = sendIssues(rowToInput(draft), now);
    if (Object.keys(issues).length > 0) {
      throw new QuoteError('invalid_proposal', 'Proposal belum lengkap', { issues });
    }

    // Versi sebelumnya yang pernah dilihat pelanggan digantikan; tautannya mati.
    await tx
      .update(proposals)
      .set({ status: 'superseded', accessTokenHash: null })
      .where(
        and(eq(proposals.quoteRequestId, req.id), inArray(proposals.status, ['sent', 'rejected'])),
      );
    const token = newToken();
    // Persentase DP DIBEKUKAN saat proposal dikirim: yang dilihat pelanggan dan yang kelak ditagih saat booking
    // dibuat sama, walau Pengaturan berubah di antaranya.
    const dpPercent = await currentDpPercent(tx);
    await tx
      .update(proposals)
      .set({
        status: 'sent',
        sentAt: now,
        accessTokenHash: hashToken(token),
        content: { ...(draft.content as Record<string, unknown>), dpPercent },
      })
      .where(eq(proposals.id, draft.id));
    await tx
      .update(quoteRequests)
      .set({ status: 'proposal_sent' })
      .where(eq(quoteRequests.id, req.id));

    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'proposal.sent',
      entity: 'quote_request',
      entityId: req.id,
      before: { status: req.status },
      after: { status: 'proposal_sent', version: draft.version, priceTotal: draft.priceTotal },
    });
    await queueEmail(tx, {
      template: 'proposal_sent',
      to: req.contactEmail,
      payload: {
        code: req.code,
        name: req.contactName,
        link: `/private-trip/proposal/${req.code}?t=${token}`,
        validUntil: draft.validUntil.toISOString(),
      },
    });
    return { code: req.code, version: draft.version, token };
  });
}

// ------------------------------------------------------------------------------------------------
// Sisi pelanggan
// ------------------------------------------------------------------------------------------------

function toView(
  req: typeof quoteRequests.$inferSelect,
  p: ProposalRecord,
  dpPercent: number,
): ProposalView {
  const input = rowToInput(p);
  const request: QuoteRequestRow = {
    code: req.code,
    status: req.status,
    destination: req.destination,
    startDate: req.startDate,
    endDate: req.endDate,
    participants: req.participants,
    durationDays: req.durationDays,
    createdAt: req.createdAt,
  };
  const proposal: ProposalRow = {
    version: p.version,
    status: p.status,
    priceTotal: p.priceTotal,
    validUntil: p.validUntil,
    sentAt: p.sentAt,
    approvedAt: p.approvedAt,
    revisionNote: p.revisionNote,
  };
  const days = Array.isArray(p.itinerary) ? (p.itinerary as ProposalDay[]) : [];
  const content: ProposalContent = {
    title: input.title,
    titleEm: input.titleEm,
    destinationNote: input.destinationNote,
    paceNote: input.paceNote,
    itinerary: days,
    included: input.included,
    excluded: input.excluded,
    stays: input.stays,
    priceLines: input.priceLines,
    priceBasis: input.priceBasis || null,
    customerNote: input.customerNote,
    settlementNote: input.settlementNote,
  };
  const dp = dpFor(p.priceTotal, dpPercent);
  return {
    request,
    proposal,
    content,
    dp: { amount: dp, balance: p.priceTotal - dp },
    sample: false,
  };
}

/**
 * Proposal untuk pelanggan berdasarkan kode DAN token akses. Token salah, versi yang sudah digantikan, draf,
 * dan kode milik permintaan lain semuanya null (halaman tidak ditemukan). Hanya kolom yang aman ditampilkan
 * yang dipetakan ke tampilan: tanpa nama, email, telepon, dan tanpa catatan internal.
 */
export async function findProposalByAccess(
  db: Executor,
  code: string,
  token: string,
): Promise<ProposalView | null> {
  if (!isRequestCode(code) || !token) return null;
  const [row] = await db
    .select({ request: quoteRequests, proposal: proposals })
    .from(proposals)
    .innerJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
    .where(
      and(
        eq(quoteRequests.code, code),
        eq(proposals.accessTokenHash, hashToken(token)),
        inArray(proposals.status, VISIBLE),
      ),
    );
  if (!row) return null;
  return toView(
    row.request,
    row.proposal,
    frozenDpPercent(row.proposal.content) ?? (await currentDpPercent(db)),
  );
}

/**
 * Proposal terkini yang sudah pernah dikirim untuk sebuah permintaan (menurut id), untuk staf (izin dicek pemanggil)
 * dan PDF. Draf tidak ikut: yang dicetak adalah apa yang dilihat pelanggan.
 */
export async function latestSentProposalView(
  db: Executor,
  requestId: string,
): Promise<ProposalView | null> {
  const [row] = await db
    .select({ request: quoteRequests, proposal: proposals })
    .from(proposals)
    .innerJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
    .where(and(eq(quoteRequests.id, requestId), inArray(proposals.status, VISIBLE)))
    .orderBy(desc(proposals.version))
    .limit(1);
  if (!row) return null;
  return toView(
    row.request,
    row.proposal,
    frozenDpPercent(row.proposal.content) ?? (await currentDpPercent(db)),
  );
}

/**
 * Menerbitkan token akses baru untuk proposal terkini sebuah permintaan (dipanggil Cek Status SETELAH kode dan
 * email terverifikasi) dan mencabut token lama. Null bila belum ada proposal yang pernah dikirim.
 */
export async function issueProposalAccess(db: Executor, code: string): Promise<string | null> {
  if (!isRequestCode(code)) return null;
  const [row] = await db
    .select({ id: proposals.id })
    .from(proposals)
    .innerJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
    .where(and(eq(quoteRequests.code, code), inArray(proposals.status, VISIBLE)))
    .orderBy(desc(proposals.version))
    .limit(1);
  if (!row) return null;
  const token = newToken();
  await db
    .update(proposals)
    .set({ accessTokenHash: hashToken(token) })
    .where(eq(proposals.id, row.id));
  return token;
}

/** Mengunci proposal dan permintaan berdasarkan kode + token; null bila tidak cocok. */
async function lockByAccess(tx: Executor, code: string, token: string) {
  if (!isRequestCode(code) || !token) return null;
  const [p] = await tx
    .select({
      id: proposals.id,
      requestId: proposals.quoteRequestId,
      status: proposals.status,
      version: proposals.version,
      validUntil: proposals.validUntil,
      content: proposals.content,
    })
    .from(proposals)
    .innerJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
    .where(
      and(
        eq(quoteRequests.code, code),
        eq(proposals.accessTokenHash, hashToken(token)),
        inArray(proposals.status, VISIBLE),
      ),
    )
    .for('update', { of: proposals });
  if (!p) return null;
  const [r] = await tx
    .select({ id: quoteRequests.id, status: quoteRequests.status })
    .from(quoteRequests)
    .where(eq(quoteRequests.id, p.requestId))
    .for('update');
  return r ? { proposal: p, request: r } : null;
}

const missingProposal = () => new QuoteError('proposal_not_found', 'Proposal tidak ditemukan');

/**
 * Pelanggan menyetujui proposal. Hanya bila proposal berstatus `sent`, permintaan Proposal terkirim, dan
 * masa berlaku belum lewat. Mencatat waktu dan IP persetujuan (wajib di skema). Dua klik atau dua tab:
 * hanya satu yang berhasil.
 *
 * Galat bertipe: proposal_not_found, invalid_state, proposal_expired.
 */
export async function approveProposal(
  db: Db,
  input: { code: string; token: string; ip?: string | null },
  now: Date = new Date(),
) {
  return db.transaction(async (tx) => {
    const found = await lockByAccess(tx, input.code, input.token);
    if (!found) throw missingProposal();
    const { proposal, request } = found;
    if (proposal.status !== 'sent' || request.status !== 'proposal_sent') {
      throw new QuoteError('invalid_state', 'Proposal ini tidak sedang menunggu persetujuan', {
        status: request.status,
      });
    }
    if (proposal.validUntil <= now) {
      throw new QuoteError('proposal_expired', 'Masa berlaku proposal sudah lewat');
    }
    // Dokumen legal dan kebijakan batal yang berlaku saat pelanggan menyetujui dibekukan di proposal, lalu disalin
    // ke booking saat dikonversi (pelanggan menyetujui versi ini, bukan versi saat admin menekan tombol).
    const acceptance = {
      ...(await currentLegalVersions(tx)),
      cancellationPolicyId: await latestCancellationPolicyId(tx),
      acceptedAt: now.toISOString(),
    };
    await tx
      .update(proposals)
      .set({
        status: 'approved',
        approvedAt: now,
        approvedIp: (input.ip?.trim() || 'tidak-diketahui').slice(0, 64),
        content: { ...(proposal.content as Record<string, unknown>), acceptance },
      })
      .where(eq(proposals.id, proposal.id));
    await tx
      .update(quoteRequests)
      .set({ status: 'approved' })
      .where(eq(quoteRequests.id, request.id));
    await writeAudit(tx, {
      action: 'proposal.approved',
      entity: 'quote_request',
      entityId: request.id,
      before: { status: request.status },
      after: { status: 'approved', version: proposal.version },
      ip: input.ip ?? null,
    });
    return { version: proposal.version };
  });
}

export const REVISION_NOTE_MIN = 3;
export const REVISION_NOTE_MAX = 1000;

/**
 * Pelanggan meminta revisi: proposal menjadi `rejected` dengan catatannya, permintaan menjadi Revisi diminta
 * (admin menyusun versi baru). Catatan wajib. Catatan pelanggan disimpan di kolom proposal, TIDAK di audit.
 *
 * Galat bertipe: proposal_not_found, invalid_state, proposal_expired, reason_required.
 */
export async function requestRevision(
  db: Db,
  input: { code: string; token: string; note: string; ip?: string | null },
  now: Date = new Date(),
) {
  const note = input.note.trim();
  if (note.length < REVISION_NOTE_MIN || note.length > REVISION_NOTE_MAX) {
    throw new QuoteError('reason_required', 'Catatan revisi wajib diisi (3 sampai 1000 karakter)');
  }
  return db.transaction(async (tx) => {
    const found = await lockByAccess(tx, input.code, input.token);
    if (!found) throw missingProposal();
    const { proposal, request } = found;
    if (proposal.status !== 'sent' || request.status !== 'proposal_sent') {
      throw new QuoteError('invalid_state', 'Proposal ini tidak sedang menunggu keputusan', {
        status: request.status,
      });
    }
    if (proposal.validUntil <= now) {
      throw new QuoteError('proposal_expired', 'Masa berlaku proposal sudah lewat');
    }
    await tx
      .update(proposals)
      .set({ status: 'rejected', revisionNote: note })
      .where(eq(proposals.id, proposal.id));
    await tx
      .update(quoteRequests)
      .set({ status: 'revision_requested' })
      .where(eq(quoteRequests.id, request.id));
    await writeAudit(tx, {
      action: 'proposal.revision_requested',
      entity: 'quote_request',
      entityId: request.id,
      before: { status: request.status },
      after: { status: 'revision_requested', version: proposal.version },
      ip: input.ip ?? null,
    });
    return { version: proposal.version };
  });
}

/**
 * Permintaan yang proposalnya sudah lewat masa berlaku tanpa keputusan menjadi `expired`. Idempotent dan
 * aman dijalankan paralel (SKIP LOCKED); dipanggil oportunistik oleh housekeeping dan boleh oleh worker.
 */
export async function expireStaleProposals(db: Db, now: Date = new Date(), batchSize = 100) {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: quoteRequests.id })
      .from(quoteRequests)
      .innerJoin(
        proposals,
        and(eq(proposals.quoteRequestId, quoteRequests.id), eq(proposals.status, 'sent')),
      )
      .where(and(eq(quoteRequests.status, 'proposal_sent'), lte(proposals.validUntil, now)))
      .orderBy(asc(proposals.validUntil))
      .limit(batchSize)
      .for('update', { of: quoteRequests, skipLocked: true });
    for (const r of due) {
      await tx.update(quoteRequests).set({ status: 'expired' }).where(eq(quoteRequests.id, r.id));
      await writeAudit(tx, {
        action: 'quote_request.expired',
        entity: 'quote_request',
        entityId: r.id,
        before: { status: 'proposal_sent' },
        after: { status: 'expired' },
      });
    }
    return due.length;
  });
}
