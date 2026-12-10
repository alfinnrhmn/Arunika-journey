import { and, count, desc, eq, gt, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { contactForm } from '../../content/about';
import { writeAudit } from '../../server/audit';
import { can, type Role } from '../../server/auth/permissions';
import type { getDb } from '../../server/db';
import { bookings, contactMessages, quoteRequests, users } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { normalizeNationalPhone } from '../quotes/schemas';

/**
 * Pesan dari formulir Kontak (halaman /contact) dan kotak masuknya di dashboard (izin `pesan.kelola`).
 *
 * Alur: pengunjung mengirim form -> pesan tersimpan berstatus `new` dan pengirim menerima email "pesan diterima"
 * (tanpa mengulang isi pesannya, supaya form ini tidak bisa dipakai mengirim teks bebas ke alamat orang lain) ->
 * staf membalas lewat email atau WhatsApp di luar sistem, lalu menandai pesan `replied`. Owner dapat menghapus pesan
 * sampah. Audit tidak pernah memuat nama, email, telepon, atau isi pesan.
 */
type Db = ReturnType<typeof getDb>;
type Executor = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

export type ContactErrorCode =
  'invalid_input' | 'too_many_messages' | 'message_not_found' | 'invalid_state' | 'forbidden';

export class ContactError extends Error {
  readonly code: ContactErrorCode;
  readonly issues: Record<string, string>;
  constructor(code: ContactErrorCode, message: string, issues: Record<string, string> = {}) {
    super(message);
    this.name = 'ContactError';
    this.code = code;
    this.issues = issues;
  }
}
export const isContactError = (e: unknown): e is ContactError => e instanceof ContactError;

/** Batas pesan per email dalam 24 jam (di luar batas per IP di rute). */
export const MAX_MESSAGES_PER_EMAIL_PER_DAY = 5;
export const MESSAGE_MIN = 10;
export const MESSAGE_MAX = 2000;

export const CONTACT_TOPICS = contactForm.topics as readonly string[];
const CODE = /^(ARJ|RQ)-\d{4}-\d{4,6}$/;

const msg = {
  topik: 'Pilih salah satu topik.',
  nama: 'Tulis nama Anda.',
  namaPendek: 'Nama terlalu pendek.',
  email: 'Tulis alamat email Anda.',
  emailFormat: 'Format email belum benar, contoh nama@email.com.',
  whatsapp: 'Nomor WhatsApp berisi 8 sampai 13 angka, contoh 0812 3456 7890.',
  kode: 'Format kode belum benar, contoh ARJ-2611-0187 atau RQ-2611-0012.',
  pesan: 'Tulis pesan Anda.',
  pesanPendek: `Pesan terlalu pendek, tulis minimal ${MESSAGE_MIN} karakter.`,
  pesanPanjang: `Pesan terlalu panjang, maksimal ${MESSAGE_MAX} karakter.`,
};

const contactSchema = z.object({
  topik: z.string({ error: msg.topik }).refine((v) => CONTACT_TOPICS.includes(v), msg.topik),
  nama: z.string({ error: msg.nama }).trim().min(1, msg.nama).min(2, msg.namaPendek).max(100),
  email: z
    .string({ error: msg.email })
    .trim()
    .toLowerCase()
    .min(1, msg.email)
    .max(160, msg.emailFormat)
    .pipe(z.email(msg.emailFormat)),
  whatsapp: z
    .string()
    .default('')
    .transform(normalizeNationalPhone)
    .refine((v) => v !== 'invalid', msg.whatsapp),
  kode: z
    .string()
    .default('')
    .transform((v) => v.replace(/\s+/g, '').toUpperCase())
    .refine((v) => v === '' || CODE.test(v), msg.kode),
  pesan: z
    .string({ error: msg.pesan })
    .trim()
    .min(1, msg.pesan)
    .min(MESSAGE_MIN, msg.pesanPendek)
    .max(MESSAGE_MAX, msg.pesanPanjang),
});

export type ContactInput = z.infer<typeof contactSchema>;
export type ContactField = keyof ContactInput;

/** Membaca isian form mentah menjadi input tervalidasi, atau melempar `invalid_input` dengan pesan per bidang. */
export function parseContactInput(raw: Record<string, unknown>): ContactInput {
  const parsed = contactSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issues: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const key = String(issue.path[0] ?? 'form');
    if (!(key in issues)) issues[key] = issue.message;
  }
  throw new ContactError('invalid_input', 'Isian belum lengkap atau belum valid', issues);
}

/**
 * Menyimpan pesan baru dalam satu transaksi: batas per email (dikunci advisory lock agar dua kiriman bersamaan
 * tidak melewatinya), baris pesan, audit, dan email "pesan diterima". Input HARUS hasil `parseContactInput`.
 */
export async function submitContactMessage(
  db: Db,
  input: ContactInput,
  meta: { ip?: string | null; now?: Date } = {},
) {
  const now = meta.now ?? new Date();
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'contact:' + input.email}))`);
    const since = new Date(now.getTime() - 24 * 3600_000);
    const [recent] = await tx
      .select({ n: count() })
      .from(contactMessages)
      .where(
        and(
          sql`lower(${contactMessages.email}) = ${input.email}`,
          gt(contactMessages.createdAt, since),
        ),
      );
    if (Number(recent?.n ?? 0) >= MAX_MESSAGES_PER_EMAIL_PER_DAY) {
      throw new ContactError(
        'too_many_messages',
        'Email ini sudah mengirim beberapa pesan hari ini',
      );
    }

    const [row] = await tx
      .insert(contactMessages)
      .values({
        name: input.nama,
        email: input.email,
        phone: input.whatsapp || null,
        topic: input.topik,
        bookingCode: input.kode || null,
        message: input.pesan,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: contactMessages.id, createdAt: contactMessages.createdAt });

    await writeAudit(tx, {
      action: 'contact.received',
      entity: 'contact_message',
      entityId: row!.id,
      // Tanpa data pribadi dan isi pesan: hanya topik dan apakah menyebut kode.
      after: { topic: input.topik, withCode: !!input.kode },
      ip: meta.ip ?? null,
    });
    await queueEmail(tx, {
      template: 'contact_received',
      to: input.email,
      payload: { name: input.nama, topic: input.topik },
    });
    return row!;
  });
}

// ------------------------------------------------------------------------------------------------
// Kotak masuk dashboard

/** "Semua" selalu tab pertama di dashboard; tab bawaan (tanpa `?tab=`) tetap `baru`, lihat parseInboxTab. */
export const INBOX_TABS = ['semua', 'baru', 'dibalas'] as const;
export type InboxTab = (typeof INBOX_TABS)[number];
export const INBOX_TAB_LABEL: Record<InboxTab, string> = {
  baru: 'Belum dibalas',
  dibalas: 'Sudah dibalas',
  semua: 'Semua',
};
export const parseInboxTab = (v: string | null): InboxTab =>
  (INBOX_TABS as readonly string[]).includes(v ?? '') ? (v as InboxTab) : 'baru';

export type MessageStatus = 'new' | 'replied';
export const MESSAGE_STATUS_LABEL: Record<MessageStatus, string> = {
  new: 'Belum dibalas',
  replied: 'Sudah dibalas',
};

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');
function searchCondition(q: string | undefined): SQL | undefined {
  const text = (q ?? '').trim().slice(0, 80);
  if (!text) return undefined;
  const like = `%${escapeLike(text)}%`;
  return or(
    sql`${contactMessages.name} ilike ${like}`,
    sql`${contactMessages.email} ilike ${like}`,
    sql`${contactMessages.bookingCode} ilike ${like}`,
    sql`${contactMessages.message} ilike ${like}`,
  );
}

export interface InboxRow {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  topic: string;
  bookingCode: string | null;
  excerpt: string;
  status: MessageStatus;
  createdAt: Date;
  repliedAt: Date | null;
}

export async function listMessages(
  db: Executor,
  filters: { tab?: InboxTab; q?: string; page?: number; pageSize?: number } = {},
) {
  const tab = filters.tab ?? 'baru';
  const pageSize = Math.min(Math.max(filters.pageSize ?? 20, 1), 100);
  const search = searchCondition(filters.q);
  const tabCondition =
    tab === 'semua' ? undefined : eq(contactMessages.status, tab === 'baru' ? 'new' : 'replied');
  const where = and(...[search, tabCondition].filter((c): c is SQL => !!c));

  const [totalRow] = await db.select({ n: count() }).from(contactMessages).where(where);
  const total = Number(totalRow?.n ?? 0);
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(Math.trunc(filters.page ?? 1) || 1, 1), lastPage);

  const rows = await db
    .select({
      id: contactMessages.id,
      name: contactMessages.name,
      email: contactMessages.email,
      phone: contactMessages.phone,
      topic: contactMessages.topic,
      bookingCode: contactMessages.bookingCode,
      excerpt: sql<string>`left(${contactMessages.message}, 140)`,
      status: contactMessages.status,
      createdAt: contactMessages.createdAt,
      repliedAt: contactMessages.repliedAt,
    })
    .from(contactMessages)
    .where(where)
    // Belum dibalas: yang paling lama menunggu di atas. Lainnya: terbaru di atas.
    .orderBy(
      tab === 'baru' ? contactMessages.createdAt : desc(contactMessages.createdAt),
      desc(contactMessages.id),
    )
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  const byStatus = await db
    .select({ status: contactMessages.status, n: count() })
    .from(contactMessages)
    .where(search)
    .groupBy(contactMessages.status);
  const n = (s: MessageStatus) => Number(byStatus.find((r) => r.status === s)?.n ?? 0);
  const counts: Record<InboxTab, number> = {
    baru: n('new'),
    dibalas: n('replied'),
    semua: n('new') + n('replied'),
  };
  return { items: rows as InboxRow[], total, page, pageSize, counts };
}

/** Jumlah pesan yang belum dibalas (lencana sidebar). */
export async function countNewMessages(db: Executor): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(contactMessages)
    .where(eq(contactMessages.status, 'new'));
  return Number(row?.n ?? 0);
}

/**
 * Satu pesan untuk halaman detail, beserta tautan ke booking atau permintaan bila kode yang disebut pengirim
 * memang ada (kode tidak dipercaya; hanya dicocokkan).
 */
export async function getMessage(db: Executor, id: string) {
  const [row] = await db
    .select({
      id: contactMessages.id,
      name: contactMessages.name,
      email: contactMessages.email,
      phone: contactMessages.phone,
      topic: contactMessages.topic,
      bookingCode: contactMessages.bookingCode,
      message: contactMessages.message,
      status: contactMessages.status,
      createdAt: contactMessages.createdAt,
      repliedAt: contactMessages.repliedAt,
      repliedByName: users.name,
    })
    .from(contactMessages)
    .leftJoin(users, eq(users.id, contactMessages.repliedBy))
    .where(eq(contactMessages.id, id))
    .limit(1);
  if (!row) return null;

  let linked: { kind: 'booking' | 'request'; id: string; code: string } | null = null;
  const code = row.bookingCode ?? '';
  if (code.startsWith('ARJ-')) {
    const [b] = await db
      .select({ id: bookings.id })
      .from(bookings)
      .where(eq(bookings.code, code))
      .limit(1);
    if (b) linked = { kind: 'booking', id: b.id, code };
  } else if (code.startsWith('RQ-')) {
    const [r] = await db
      .select({ id: quoteRequests.id })
      .from(quoteRequests)
      .where(eq(quoteRequests.code, code))
      .limit(1);
    if (r) linked = { kind: 'request', id: r.id, code };
  }
  return { ...row, status: row.status as MessageStatus, linked };
}

/** Menandai pesan sudah dibalas (`replied`) atau membukanya lagi (`new`). Status yang sama ditolak `invalid_state`. */
export async function setMessageReplied(
  db: Db,
  args: { id: string; actorId: string; replied: boolean; now?: Date },
) {
  const now = args.now ?? new Date();
  return db.transaction(async (tx) => {
    const from: MessageStatus = args.replied ? 'new' : 'replied';
    const [row] = await tx
      .update(contactMessages)
      .set(
        args.replied
          ? { status: 'replied', repliedAt: now, repliedBy: args.actorId, updatedAt: now }
          : { status: 'new', repliedAt: null, repliedBy: null, updatedAt: now },
      )
      .where(and(eq(contactMessages.id, args.id), eq(contactMessages.status, from)))
      .returning({ id: contactMessages.id });
    if (!row) {
      const [exists] = await tx
        .select({ id: contactMessages.id })
        .from(contactMessages)
        .where(eq(contactMessages.id, args.id))
        .limit(1);
      throw exists
        ? new ContactError('invalid_state', 'Status pesan sudah berubah')
        : new ContactError('message_not_found', 'Pesan tidak ditemukan');
    }
    await writeAudit(tx, {
      actorId: args.actorId,
      action: args.replied ? 'contact.replied' : 'contact.reopened',
      entity: 'contact_message',
      entityId: args.id,
      before: { status: from },
      after: { status: args.replied ? 'replied' : 'new' },
    });
  });
}

/** Menghapus pesan (mis. spam). Hanya peran dengan izin `pesan.hapus` (Owner); diperiksa juga di sini. */
export async function deleteMessage(db: Db, args: { id: string; actorId: string; role: Role }) {
  if (!can(args.role, 'pesan.hapus')) {
    throw new ContactError('forbidden', 'Hanya Owner yang dapat menghapus pesan');
  }
  return db.transaction(async (tx) => {
    const [row] = await tx
      .delete(contactMessages)
      .where(eq(contactMessages.id, args.id))
      .returning({ status: contactMessages.status, topic: contactMessages.topic });
    if (!row) throw new ContactError('message_not_found', 'Pesan tidak ditemukan');
    await writeAudit(tx, {
      actorId: args.actorId,
      action: 'contact.deleted',
      entity: 'contact_message',
      entityId: args.id,
      before: { status: row.status, topic: row.topic },
    });
  });
}
