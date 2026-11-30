/**
 * Galat domain Private Trip (Request a Quote). Halaman dan rute memetakan `code` ke tanggapan; kode ini bagian
 * dari kontrak dan tidak boleh berubah sembarangan.
 */
export type QuoteErrorCode =
  /** Isian tidak lolos validasi server; `detail.issues` berisi peta bidang ke pesan. */
  | 'invalid_input'
  /** Email yang sama sudah mengirim terlalu banyak permintaan dalam 24 jam terakhir. */
  | 'too_many_requests'
  /** Aksi dashboard: permintaan tidak ada. */
  | 'request_not_found'
  /** Aksi dashboard: status permintaan tidak mengizinkan aksi ini (`detail.status`). */
  | 'invalid_state'
  /** Aksi dashboard: permintaan sudah punya PIC (`detail.mine` bila PIC-nya pelaku sendiri). */
  | 'already_assigned'
  /** Aksi dashboard: pelaku tidak berhak (mis. melepas PIC orang lain bukan sebagai Owner). */
  | 'forbidden'
  /** Aksi dashboard: alasan penutupan kosong atau di luar 3 sampai 500 karakter. */
  | 'reason_required'
  /** Proposal: isian tidak valid atau belum lengkap untuk dikirim (`detail.issues`: peta jalur bidang ke pesan). */
  | 'invalid_proposal'
  /** Pelanggan: proposal tidak ada, token salah, atau sudah digantikan versi baru. */
  | 'proposal_not_found'
  /** Pelanggan: masa berlaku proposal sudah lewat. */
  | 'proposal_expired';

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
