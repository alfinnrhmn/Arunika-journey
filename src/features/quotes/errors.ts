/**
 * Galat domain Private Trip (Request a Quote). Halaman dan rute memetakan `code` ke tanggapan; kode ini bagian
 * dari kontrak dan tidak boleh berubah sembarangan.
 */
export type QuoteErrorCode =
  /** Isian tidak lolos validasi server; `detail.issues` berisi peta bidang ke pesan. */
  | 'invalid_input'
  /** Email yang sama sudah mengirim terlalu banyak permintaan dalam 24 jam terakhir. */
  | 'too_many_requests';

export class QuoteError extends Error {
  readonly code: QuoteErrorCode;
  readonly detail: Record<string, unknown>;

  constructor(code: QuoteErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'QuoteError';
    this.code = code;
    this.detail = detail;
  }
}

export const isQuoteError = (e: unknown): e is QuoteError => e instanceof QuoteError;
