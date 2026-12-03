import { and, gt, sql } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import { nextCode } from '../../server/db/codes';
import { quoteRequests } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { QuoteError } from './errors';
import { requestIssues, requestSchema, type RequestInput } from './schemas';

type Db = ReturnType<typeof getDb>;

/** Batas permintaan per email dalam 24 jam: cukup longgar untuk salah ketik, cukup ketat untuk membanjiri admin. */
export const MAX_REQUESTS_PER_EMAIL_PER_DAY = 5;

/** Saluran pesanan yang dicatat staf (telepon, WhatsApp, atau datang langsung); disimpan di `source` sebagai `staf-<saluran>`. */
export const MANUAL_CHANNELS = ['telepon', 'whatsapp', 'langsung'] as const;
export type ManualChannel = (typeof MANUAL_CHANNELS)[number];
export const MANUAL_CHANNEL_LABEL: Record<ManualChannel, string> = {
  telepon: 'Telepon',
  whatsapp: 'WhatsApp',
  langsung: 'Datang langsung',
};
/** Teks sumber permintaan untuk staf; nilai yang tidak dikenal tidak pernah dipantulkan. */
export function manualSourceLabel(source: string | null): string | null {
  const m = /^staf-(.+)$/.exec(source ?? '');
  const channel = (MANUAL_CHANNELS as readonly string[]).includes(m?.[1] ?? '')
    ? (m![1] as ManualChannel)
    : null;
  return channel ? `Dicatat staf (${MANUAL_CHANNEL_LABEL[channel]})` : null;
}

/** Membaca badan permintaan mentah (JSON dari form) menjadi input tervalidasi, atau melempar `invalid_input`. */
export function parseRequestInput(raw: unknown, now: Date = new Date()): RequestInput {
  const parsed = requestSchema(now).safeParse(raw);
  if (!parsed.success) {
    throw new QuoteError('invalid_input', 'Isian belum lengkap atau belum valid', {
      issues: requestIssues(parsed.error),
    });
  }
  return parsed.data;
}

/**
 * Menyimpan permintaan Private Trip: satu transaksi (batas per email, kode RQ lewat `nextCode`, baris permintaan
 * berstatus `pending_review`, audit, antrean email). Bila apa pun gagal, nomor kode ikut batal. Input HARUS hasil
 * `parseRequestInput`. Harga tidak ada di tahap ini: harga final hanya lewat proposal dari admin.
 *
 * Dicatat staf (`meta.manual`, izin diperiksa pemanggil): permintaan dari telepon, WhatsApp, atau tatap muka. Aturannya
 * sama (validasi, kode, audit, email penerimaan), kecuali tanpa batas per email (staf yang mengetik, bukan form publik),
 * `source` = `staf-<saluran>`, dan pencatat otomatis menjadi PIC.
 *
 * Galat bertipe (`QuoteError`): too_many_requests.
 */
export async function submitQuoteRequest(
  db: Db,
  input: RequestInput,
  meta: {
    ip?: string | null;
    now?: Date;
    manual?: { actorId: string; channel: ManualChannel };
  } = {},
) {
  const now = meta.now ?? new Date();
  return db.transaction(async (tx) => {
    // Kunci per email: dua pengiriman bersamaan dari email yang sama diproses berurutan, jadi batas tidak bisa dilewati.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'quote:' + input.email}))`);
    const since = new Date(now.getTime() - 24 * 3600_000);
    const [recent] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(quoteRequests)
      .where(
        and(
          sql`lower(${quoteRequests.contactEmail}) = ${input.email}`,
          gt(quoteRequests.createdAt, since),
        ),
      );
    if (!meta.manual && (recent?.n ?? 0) >= MAX_REQUESTS_PER_EMAIL_PER_DAY) {
      throw new QuoteError(
        'too_many_requests',
        'Email ini sudah mengirim beberapa permintaan hari ini',
      );
    }

    const code = await nextCode(tx, 'RQ', now);
    const [row] = await tx
      .insert(quoteRequests)
      .values({
        code,
        contactName: input.nama,
        contactEmail: input.email,
        contactPhone: input.telepon,
        destination: input.tujuan.length > 0 ? input.tujuan.join(', ') : null,
        startDate: input.tanggal,
        flexibleDates: input.fleksibel,
        participants: input.dewasa + input.anak,
        children: input.anak,
        durationDays: Number(input.durasi),
        budget: input.anggaran || null,
        notes: input.cerita || null,
        source: meta.manual ? `staf-${meta.manual.channel}` : input.sumber || null,
        assignedTo: meta.manual?.actorId ?? null,
      })
      .returning({
        id: quoteRequests.id,
        code: quoteRequests.code,
        status: quoteRequests.status,
        createdAt: quoteRequests.createdAt,
      });

    await writeAudit(tx, {
      actorId: meta.manual?.actorId ?? null,
      action: meta.manual ? 'quote_request.created_manual' : 'quote_request.submitted',
      entity: 'quote_request',
      entityId: row!.id,
      // Tanpa data pribadi (nama, email, telepon, cerita): hanya kode dan ukuran permintaan.
      after: {
        code,
        status: row!.status,
        participants: input.dewasa + input.anak,
        ...(meta.manual ? { channel: meta.manual.channel } : {}),
      },
      ip: meta.ip ?? null,
    });
    await queueEmail(tx, {
      template: 'quote_request_received',
      to: input.email,
      payload: { code, name: input.nama },
    });
    return row!;
  });
}
