import { and, asc, eq, lte, sql } from 'drizzle-orm';
import type { getDb } from '../db';
import { outbox } from '../db/schema';
import { renderEmail } from './templates';
import { EmailSendError, type EmailTransport } from './transport';

/**
 * Pengirim antrean `outbox` (kanal email). Dipanggil oleh housekeeping (oportunistik), skrip `npm run outbox:send`,
 * atau worker kelak; aman dijalankan paralel (`FOR UPDATE SKIP LOCKED`, satu baris per transaksi, jadi kunci tidak
 * ditahan lama).
 *
 *  - Sukses: status `sent`, `sent_at` terisi, dan `payload.link` DIHAPUS (berisi token akses mentah; tidak boleh
 *    tinggal di database setelah dipakai).
 *  - Gagal sementara: percobaan bertambah, `scheduled_at` digeser (1 mnt, 5 mnt, 30 mnt, 2 jam, 12 jam), `last_error`
 *    hanya berisi pesan singkat (tidak pernah isi email atau alamat). Setelah `maxAttempts` menjadi `failed`.
 *  - Gagal permanen (penolakan penyedia, template tidak dikenal): langsung `failed`.
 *  - Semantik at-least-once: bila email terkirim tetapi pembaruan baris gagal, email bisa terkirim dua kali.
 */
type Db = ReturnType<typeof getDb>;

export const BACKOFF_MINUTES = [1, 5, 30, 120, 720];
export const MAX_ATTEMPTS = 5;

export interface SendReport {
  sent: number;
  retried: number;
  failed: number;
}

/** Header berhenti berlangganan (RFC 2369) dan satu klik (RFC 8058) yang diminta Gmail/Yahoo untuk email massal. */
export function unsubscribeHeaders(url: string): Record<string, string> {
  return {
    'List-Unsubscribe': `<${url}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

export async function processOutbox(
  db: Db,
  opts: {
    transport: EmailTransport;
    from: string;
    siteUrl: string;
    now?: Date;
    batch?: number;
    maxAttempts?: number;
  },
): Promise<SendReport> {
  const now = opts.now ?? new Date();
  // Jatuh tempo ditentukan JAM DATABASE (yang mengisi scheduled_at, bermikrodetik), bukan new Date() yang hanya
  // milidetik dan bisa berselisih dengan jam database: baris yang baru masuk bisa dianggap belum jatuh tempo.
  // `now` eksplisit (tes, pemulihan terjadwal) tetap dihormati. Penjadwalan ulang memakai `now` JS.
  const due = opts.now ? lte(outbox.scheduledAt, opts.now) : sql`${outbox.scheduledAt} <= now()`;
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
  const report: SendReport = { sent: 0, retried: 0, failed: 0 };

  for (let i = 0; i < (opts.batch ?? 20); i++) {
    const outcome = await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(outbox)
        .where(and(eq(outbox.status, 'pending'), eq(outbox.channel, 'email'), due))
        .orderBy(asc(outbox.scheduledAt), asc(outbox.id))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!row) return null;

      const rendered = renderEmail(row.template, row.payload, opts.siteUrl);
      if (!rendered) {
        await tx
          .update(outbox)
          .set({
            status: 'failed',
            attempts: row.attempts + 1,
            lastError: 'template tidak dikenal',
          })
          .where(eq(outbox.id, row.id));
        return 'failed' as const;
      }

      try {
        await opts.transport.send({
          from: opts.from,
          to: row.toAddress,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
          ...(rendered.unsubscribeUrl
            ? { headers: unsubscribeHeaders(rendered.unsubscribeUrl) }
            : {}),
        });
      } catch (e) {
        const attempts = row.attempts + 1;
        const retryable = e instanceof EmailSendError ? e.retryable : true;
        const message = e instanceof EmailSendError ? e.message : 'pengiriman gagal';
        if (!retryable || attempts >= maxAttempts) {
          await tx
            .update(outbox)
            .set({ status: 'failed', attempts, lastError: message })
            .where(eq(outbox.id, row.id));
          return 'failed' as const;
        }
        const wait = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)]!;
        await tx
          .update(outbox)
          .set({
            attempts,
            lastError: message,
            scheduledAt: new Date(now.getTime() + wait * 60_000),
          })
          .where(eq(outbox.id, row.id));
        return 'retried' as const;
      }

      // Tautan bertoken (akses pesanan, berhenti berlangganan) tidak disimpan setelah terkirim.
      const rest = { ...row.payload };
      delete rest.link;
      delete rest.unsubscribe;
      await tx
        .update(outbox)
        .set({
          status: 'sent',
          sentAt: now,
          attempts: row.attempts + 1,
          lastError: null,
          payload: rest,
        })
        .where(eq(outbox.id, row.id));
      return 'sent' as const;
    });
    if (!outcome) break;
    report[outcome]++;
  }
  return report;
}
