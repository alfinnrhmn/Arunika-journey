/**
 * Pengiriman email lewat penyedia HTTP. Antarmuka `EmailTransport` memisahkan pemilihan penyedia dari antrean
 * (sender.ts), jadi mengganti penyedia hanya mengubah berkas ini.
 *
 * Konfigurasi dari lingkungan: `EMAIL_API_KEY` dan `EMAIL_FROM` (mis. `Arunika Journey <halo@domain.id>`; domain
 * pengirim harus sudah diverifikasi di penyedia). Penyedia bawaan: Resend (tingkat gratis ada; tanpa dependensi,
 * hanya `fetch`). Tanpa kunci: di produksi tidak ada pengirim (antrean menunggu, tidak dianggap terkirim); di
 * pengembangan memakai transport log yang TIDAK mencetak isi atau tautan, hanya template dan domain penerima.
 */
export interface OutgoingEmail {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface EmailTransport {
  readonly name: string;
  /** Melempar `EmailSendError` bila gagal; `retryable=false` untuk penolakan permanen (alamat tidak valid, dst). */
  send(email: OutgoingEmail): Promise<void>;
}

export class EmailSendError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'EmailSendError';
  }
}

export function resendTransport(apiKey: string, fetchImpl: typeof fetch = fetch): EmailTransport {
  return {
    name: 'resend',
    async send(email) {
      let res: Response;
      try {
        res = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: email.from,
            to: [email.to],
            subject: email.subject,
            text: email.text,
            html: email.html,
          }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        throw new EmailSendError('koneksi ke penyedia email gagal', true);
      }
      if (res.ok) return;
      // 4xx selain 408/429 adalah penolakan permanen (kunci salah, alamat tidak valid): mengulang tidak membantu.
      const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
      throw new EmailSendError(`penyedia email menjawab ${res.status}`, retryable);
    },
  };
}

/** Pengembangan: tidak mengirim apa pun dan tidak mencetak isi (bisa memuat tautan bertoken). */
export function logTransport(log: (line: string) => void = console.log): EmailTransport {
  return {
    name: 'log',
    async send(email) {
      log(`[email] (dev, tidak dikirim) "${email.subject}" ke *@${email.to.split('@')[1] ?? '?'}`);
    },
  };
}

/** Pemilihan dari lingkungan; null = tidak ada pengirim (produksi tanpa kunci). */
export function transportFromEnv(
  env: Record<string, string | undefined> = process.env,
): { transport: EmailTransport; from: string } | null {
  const key = env.EMAIL_API_KEY?.trim();
  const from = env.EMAIL_FROM?.trim();
  if (key && from) return { transport: resendTransport(key), from };
  if (env.NODE_ENV === 'production') return null;
  return { transport: logTransport(), from: from || 'Arunika Journey <noreply@localhost>' };
}
