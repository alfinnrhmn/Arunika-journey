import { formatDateShort } from '../../lib/format';
import type { PaymentQueueItem } from '../../features/payments';
import type { Role } from '../../server/auth/permissions';

/**
 * Pembantu tampilan dashboard. Tidak berisi aturan bisnis atau izin: status dan nominal datang dari domain,
 * izin diputuskan server (`guard`/`can`). Di sini hanya format, label, dan pemetaan kunci kilas balik ke teks.
 */

export const ROLE_LABEL: Record<Role, string> = {
  owner: 'Owner',
  admin_ops: 'Admin Operasional',
};

/** "Reza Pratama" -> "RP"; satu kata -> dua huruf pertama. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  const letters = words.length === 1 ? words[0]!.slice(0, 2) : words[0]![0]! + words[1]![0]!;
  return letters.toUpperCase();
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const p2 = (n: number) => String(n).padStart(2, '0');

/** Cap waktu dalam WIB (UTC+7), dihitung dari UTC agar sama di server mana pun: "21 Nov, 20.04". */
export function stamp(date: Date, withYear = false): string {
  const s = new Date(date.getTime() + 7 * 3_600_000);
  const day = `${s.getUTCDate()} ${MONTHS[s.getUTCMonth()]}${withYear ? ` ${s.getUTCFullYear()}` : ''}`;
  return `${day}, ${p2(s.getUTCHours())}.${p2(s.getUTCMinutes())}`;
}

/** Selisih ke `now` dalam bahasa lazim: "14 jam lalu". Untuk waktu di masa depan: "dalam 2 jam". */
export function ago(date: Date, now: Date): string {
  const diff = now.getTime() - date.getTime();
  const min = Math.floor(Math.abs(diff) / 60_000);
  if (min < 1) return 'baru saja';
  let text: string;
  if (min < 60) text = `${min} menit`;
  else if (min < 1440) text = `${Math.floor(min / 60)} jam`;
  else text = `${Math.floor(min / 1440)} hari`;
  return diff >= 0 ? `${text} lalu` : `dalam ${text}`;
}

export const dateWithDay = (iso: string) => formatDateShort(iso);

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}

type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'neutral';

export function paymentBadge(status: PaymentQueueItem['status']): { label: string; tone: Tone } {
  switch (status) {
    case 'needs_verification':
      return { label: 'Perlu verifikasi', tone: 'warn' };
    case 'paid':
      return { label: 'Terverifikasi', tone: 'ok' };
    case 'rejected':
      return { label: 'Ditolak', tone: 'bad' };
    case 'refunded':
      return { label: 'Refund', tone: 'info' };
    case 'partially_refunded':
      return { label: 'Refund sebagian', tone: 'info' };
    case 'pending':
      return { label: 'Menunggu bukti', tone: 'neutral' };
    case 'failed':
      return { label: 'Gagal', tone: 'bad' };
    default:
      return { label: 'Kedaluwarsa', tone: 'neutral' };
  }
}

export const KIND_LABEL = { dp: 'DP', balance: 'Pelunasan' } as const;

export const BOOKING_STATUS_LABEL: Record<PaymentQueueItem['bookingStatus'], string> = {
  draft: 'Draf',
  pending_payment: 'Pending Payment',
  confirmed: 'Confirmed',
  completed: 'Completed',
  expired: 'Expired',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
  needs_attention: 'Perlu perhatian',
};

export const PARTICIPANT_LABEL = { adult: 'Dewasa', child: 'Anak', infant: 'Bayi' } as const;

/**
 * Kilas balik halaman Pembayaran. Kunci tetap dari redirect endpoint aksi dipetakan ke teks di sini; nilai
 * query mentah tidak pernah dipantulkan ke HTML (kunci tak dikenal diabaikan).
 */
export interface Flash {
  tone: 'ok' | 'warn' | 'bad';
  text: string;
}
const RESULTS: Record<string, Flash> = {
  disetujui: {
    tone: 'ok',
    text: 'Pembayaran disetujui. Booking menjadi Confirmed dan email konfirmasi dikirim ke pemesan.',
  },
  'perlu-perhatian': {
    tone: 'warn',
    text: 'Pembayaran disetujui, tetapi kursi jadwal sudah habis. Booking masuk status Perlu perhatian: putuskan refund atau pindah jadwal.',
  },
  ditolak: {
    tone: 'ok',
    text: 'Bukti ditolak. Kursi dilepas kembali ke jadwal dan pemesan diberi tahu lewat email beserta alasannya.',
  },
};
const ERRORS: Record<string, Flash> = {
  'tidak-ditemukan': { tone: 'bad', text: 'Pembayaran tidak ditemukan.' },
  status: {
    tone: 'bad',
    text: 'Pembayaran ini sudah diputuskan atau statusnya berubah. Muat ulang antrean untuk melihat keadaan terbaru.',
  },
  alasan: {
    tone: 'bad',
    text: 'Alasan penolakan wajib diisi (3 sampai 500 karakter). Tidak ada yang diubah.',
  },
};
export function paymentFlash(result: string | null, error: string | null): Flash | null {
  if (error && Object.hasOwn(ERRORS, error)) return ERRORS[error]!;
  if (result && Object.hasOwn(RESULTS, result)) return RESULTS[result]!;
  return null;
}

// ---- Pembatalan dan refund ----

const CANCEL_RESULTS: Record<string, Flash> = {
  dibatalkan: {
    tone: 'ok',
    text: 'Reservasi dibatalkan, kursi dilepas, dan pemesan diberi tahu lewat email. Bila ada refund, pengajuannya menunggu persetujuan Owner.',
  },
  dibuat: {
    tone: 'ok',
    text: 'Reservasi manual dibuat dan pembayaran dicatat. Booking langsung Confirmed dan pemesan menerima email konfirmasi.',
  },
  dicatat: {
    tone: 'ok',
    text: 'Pembayaran dicatat dan disetujui. Pemesan menerima email konfirmasi.',
  },
  diubah: {
    tone: 'ok',
    text: 'Data pemesan dan peserta disimpan.',
  },
  'tak-berubah': { tone: 'ok', text: 'Tidak ada perubahan.' },
  'peserta-diubah': {
    tone: 'ok',
    text: 'Jumlah peserta diubah: kursi, total, dan tagihan disesuaikan, dan pemesan diberi tahu lewat email. Bila ada refund, pengajuannya menunggu persetujuan Owner.',
  },
  diperpanjang: {
    tone: 'ok',
    text: 'Batas pelunasan diperpanjang. Pengingat akan dikirim ulang dan pemesan diberi tahu lewat email.',
  },
  dipindah: {
    tone: 'ok',
    text: 'Jadwal reservasi dipindah. Kursi lama dilepas, kursi baru ditahan, harga mengikuti jadwal baru (refund selisih, bila ada, menunggu persetujuan Owner), dan pemesan diberi tahu lewat email.',
  },
  'batal-ditolak': {
    tone: 'ok',
    text: 'Pengajuan pembatalan ditolak. Reservasi tetap Confirmed dan pemesan diberi tahu lewat email.',
  },
  'kirim-konfirmasi': {
    tone: 'ok',
    text: 'Email konfirmasi dengan angka pembayaran terbaru masuk antrean kirim ke alamat email pemesan yang tersimpan sekarang.',
  },
  'kirim-tagihan': {
    tone: 'ok',
    text: 'Email tagihan DP masuk antrean kirim ke alamat email pemesan yang tersimpan sekarang.',
  },
};
const CANCEL_ERRORS: Record<string, Flash> = {
  'tidak-ditemukan': { tone: 'bad', text: 'Reservasi tidak ditemukan.' },
  pdf: {
    tone: 'bad',
    text: 'Ringkasan PDF hanya tersedia untuk reservasi Confirmed atau Selesai.',
  },
  status: {
    tone: 'bad',
    text: 'Status reservasi sudah berubah, jadi aksi tidak dijalankan. Halaman ini menampilkan keadaan terbaru.',
  },
  alasan: {
    tone: 'bad',
    text: 'Alasan wajib diisi (3 sampai 500 karakter). Tidak ada yang diubah.',
  },
  nominal: {
    tone: 'bad',
    text: 'Nominal refund tidak valid: harus bilangan bulat dan tidak boleh melebihi jumlah yang sudah dibayar. Tidak ada yang diubah.',
  },
  verifikasi: {
    tone: 'bad',
    text: 'Ada bukti pembayaran yang belum diverifikasi. Putuskan dulu di Pembayaran, lalu batalkan. Tidak ada yang diubah.',
  },
  konfirmasi: {
    tone: 'bad',
    text: 'Centang konfirmasi dulu untuk membatalkan. Tidak ada yang diubah.',
  },
  bayar: {
    tone: 'bad',
    text: 'Pembayaran tidak dicatat: nominal atau metode tidak valid. DP harus antara DP dan total; pelunasan harus sama dengan sisa tagihan.',
  },
  pindah: {
    tone: 'bad',
    text: 'Jadwal tidak dipindah: pilih jadwal lain dari paket yang sama yang masih terbuka dan cukup kursinya. Tidak ada yang diubah.',
  },
  batas: {
    tone: 'bad',
    text: 'Batas tidak diperpanjang: tanggal harus sesudah hari ini dan batas lama, dan tidak melewati hari berangkat. Tidak ada yang diubah.',
  },
  kuota: {
    tone: 'bad',
    text: 'Kursi di jadwal tujuan sudah tidak cukup. Pilih jadwal lain. Tidak ada yang diubah.',
  },
  antrean: {
    tone: 'bad',
    text: 'Ada bukti pembayaran yang menunggu verifikasi. Putuskan di antrean Pembayaran dulu. Tidak ada yang diubah.',
  },
  refund: {
    tone: 'bad',
    text: 'Masih ada refund yang belum selesai untuk reservasi ini. Putuskan dan transfer dulu, baru pindahkan jadwal. Tidak ada yang diubah.',
  },
  'kirim-jeda': {
    tone: 'bad',
    text: 'Email yang sama baru saja diantrekan untuk reservasi ini. Tunggu 5 menit sebelum mengirim ulang.',
  },
};
export function cancelFlash(result: string | null, error: string | null): Flash | null {
  if (error && Object.hasOwn(CANCEL_ERRORS, error)) return CANCEL_ERRORS[error]!;
  if (result && Object.hasOwn(CANCEL_RESULTS, result)) return CANCEL_RESULTS[result]!;
  return null;
}

/**
 * Tahap permintaan yang sudah jadi booking, dari status booking terbarunya: menunggu DP, Confirmed (menunggu
 * pelunasan atau lunas), atau perjalanan selesai. Null bila permintaan belum jadi booking.
 */
export function requestStage(r: {
  status: string;
  bookingStatus?: string | null;
  bookingBalance?: string | null;
}): { label: string; tone: BookingTone } | null {
  if (r.status !== 'converted') return null;
  switch (r.bookingStatus) {
    case 'pending_payment':
      return { label: 'Menunggu DP', tone: 'warn' };
    case 'confirmed':
      return r.bookingBalance === 'paid'
        ? { label: 'Confirmed · lunas', tone: 'ok' }
        : { label: 'Confirmed · menunggu pelunasan', tone: 'ok' };
    case 'completed':
      return { label: 'Perjalanan selesai', tone: 'info' };
    default:
      return { label: 'Sudah jadi booking', tone: 'neutral' };
  }
}

// ---- Reservasi ----

type BookingTone = 'ok' | 'warn' | 'bad' | 'info' | 'neutral';

/** Lencana status booking (teks dari features/reservations, di sini hanya warnanya). */
export function bookingTone(status: string): BookingTone {
  switch (status) {
    case 'confirmed':
      return 'ok';
    // Perjalanan sudah selesai: tidak ada lagi yang perlu ditindak, jadi bukan hijau "sedang berjalan" seperti Confirmed.
    case 'completed':
      return 'info';
    case 'pending_payment':
      return 'warn';
    case 'needs_attention':
    case 'cancelled':
      return 'bad';
    case 'refunded':
      return 'info';
    default:
      return 'neutral';
  }
}

/**
 * Tautan WhatsApp dari nomor telepon pemesan, hanya bila nomor bisa dinormalkan dengan aman ke format
 * internasional Indonesia (08xx, 628xx, atau +628xx; spasi, titik, tanda hubung, dan kurung diabaikan).
 * Selain itu null, supaya tidak pernah menautkan nomor yang salah atau teks bebas.
 */
export function whatsappLink(phone: string): string | null {
  const cleaned = phone.replace(/[\s.\-()]/g, '');
  if (!/^\+?\d{9,16}$/.test(cleaned)) return null;
  const digits = cleaned.replace(/^\+/, '');
  let intl: string;
  if (digits.startsWith('0')) intl = `62${digits.slice(1)}`;
  else if (digits.startsWith('62')) intl = digits;
  else return null;
  return /^628\d{7,12}$/.test(intl) ? `https://wa.me/${intl}` : null;
}

/** Peristiwa log audit yang dikenal dipetakan ke kalimat; kode lain tidak pernah dipantulkan mentah. */
export function eventLabel(action: string): string {
  switch (action) {
    case 'booking.created':
      return 'Reservasi dibuat';
    case 'payment.proof_submitted':
      return 'Bukti pembayaran diunggah';
    case 'payment.approved':
      return 'Pembayaran disetujui';
    case 'payment.rejected':
      return 'Pembayaran ditolak';
    case 'booking.expired':
      return 'Reservasi kedaluwarsa';
    case 'booking.balance_overdue':
      return 'Pelunasan melewati jatuh tempo';
    case 'booking.balance_extended':
      return 'Batas pelunasan diperpanjang';
    case 'booking.completed':
      return 'Perjalanan selesai';
    case 'booking.created_manual':
      return 'Reservasi manual dibuat';
    case 'payment.recorded':
      return 'Pembayaran dicatat staf';
    case 'booking.details_updated':
      return 'Data pemesan atau peserta diubah';
    case 'booking.moved':
      return 'Jadwal dipindah';
    case 'booking.party_changed':
      return 'Jumlah peserta diubah';
    case 'booking.email_resent':
      return 'Email dikirim ulang ke pemesan';
    case 'booking.cancelled':
      return 'Reservasi dibatalkan';
    case 'booking.cancel_requested':
      return 'Pelanggan mengajukan pembatalan';
    case 'booking.cancel_request_declined':
      return 'Pengajuan pembatalan ditolak';
    case 'refund.requested':
      return 'Refund diajukan';
    case 'refund.approved':
      return 'Refund disetujui';
    case 'refund.rejected':
      return 'Refund ditolak';
    case 'refund.processed':
      return 'Refund ditransfer';
    case 'quote_request.submitted':
      return 'Permintaan diterima';
    case 'quote_request.claimed':
      return 'PIC diambil';
    case 'quote_request.released':
      return 'PIC dilepas';
    case 'quote_request.work_started':
      return 'Mulai menyusun proposal';
    case 'quote_request.declined':
      return 'Ditutup: tidak dilanjutkan';
    case 'proposal.draft_saved':
      return 'Draf proposal disimpan';
    case 'proposal.sent':
      return 'Proposal dikirim ke pelanggan';
    case 'proposal.approved':
      return 'Pelanggan menyetujui proposal';
    case 'proposal.revision_requested':
      return 'Pelanggan meminta revisi';
    case 'quote_request.expired':
      return 'Kedaluwarsa: proposal tidak diputuskan';
    case 'quote_request.converted':
      return 'Booking dan tagihan DP dibuat';
    case 'quote_request.payment_link_resent':
      return 'Tautan pembayaran dikirim ulang';
    case 'quote_request.reopened':
      return 'Dibuka lagi: batas bayar DP lewat';
    default:
      return 'Perubahan tercatat';
  }
}

/**
 * Tujuan tombol "Kembali ke Reservasi": hanya jalur daftar reservasi (beserta query filternya) yang diterima.
 * Selain itu diabaikan, mencegah open redirect lewat `?balik=`.
 */
export function safeBack(
  value: string | null | undefined,
  base:
    | '/dashboard/reservasi'
    | '/dashboard/request'
    | '/dashboard/jadwal'
    | '/dashboard/pembayaran'
    | '/dashboard/refund'
    | '/dashboard/kotak-masuk' = '/dashboard/reservasi',
): string {
  if (!value) return base;
  if (value.includes('..') || value.includes('//') || value.includes('\\')) return base;
  // Daftar Pembayaran dan Request juga boleh menjadi asal dari halaman detailnya (`/dashboard/pembayaran/<uuid>`,
  // `/dashboard/request/<uuid>`).
  const sub =
    base === '/dashboard/pembayaran' || base === '/dashboard/request' ? '(\\/[0-9a-f-]{36})?' : '';
  const re = new RegExp(`^${base.replace(/\//g, '\\/')}${sub}(\\?[A-Za-z0-9\\-._~%&=+/]*)?$`);
  return re.test(value) ? value : base;
}

// ---- Request Private Trip ----

/** Warna lencana status permintaan (teksnya dari features/quotes). */
export function requestTone(status: string): BookingTone {
  switch (status) {
    case 'pending_review':
    case 'proposal_sent':
    case 'revision_requested':
      return 'warn';
    case 'in_progress':
      return 'info';
    case 'approved':
    case 'converted':
      return 'ok';
    default:
      return 'neutral';
  }
}

const REQUEST_RESULTS: Record<string, Flash> = {
  dibuat: {
    tone: 'ok',
    text: 'Permintaan dicatat. Anda menjadi PIC dan pemesan menerima email penerimaan.',
  },
  ambil: { tone: 'ok', text: 'Anda sekarang PIC permintaan ini.' },
  lepas: { tone: 'ok', text: 'PIC dilepas. Permintaan kembali tanpa PIC.' },
  mulai: {
    tone: 'ok',
    text: 'Permintaan mulai disusun. Anda menjadi PIC bila sebelumnya belum ada.',
  },
  ditutup: { tone: 'ok', text: 'Permintaan ditutup sebagai Tidak dilanjutkan.' },
  booking: {
    tone: 'ok',
    text: 'Booking dan tagihan DP dibuat. Pelanggan menerima tautan pembayaran lewat email dan Cek Status; buktinya masuk ke antrean Pembayaran.',
  },
  tautan: {
    tone: 'ok',
    text: 'Tautan pembayaran baru dikirim ke email pemesan. Tautan sebelumnya tidak berlaku lagi.',
  },
  'proposal-kirim': {
    tone: 'ok',
    text: 'Proposal terkirim. Pelanggan melihatnya lewat tautan di email atau lewat Cek Status.',
  },
};
const REQUEST_ERRORS: Record<string, Flash> = {
  'tidak-ditemukan': { tone: 'bad', text: 'Permintaan tidak ditemukan.' },
  status: {
    tone: 'bad',
    text: 'Status permintaan sudah berubah, jadi aksi tidak dijalankan. Halaman ini sudah menampilkan keadaan terbaru.',
  },
  'sudah-ada-pic': {
    tone: 'bad',
    text: 'Permintaan ini sudah diambil admin lain. Tidak ada yang diubah.',
  },
  'bukan-pic': { tone: 'bad', text: 'Hanya PIC permintaan ini atau Owner yang dapat melepas PIC.' },
  alasan: {
    tone: 'bad',
    text: 'Alasan penutupan wajib diisi (3 sampai 500 karakter). Tidak ada yang diubah.',
  },
  aksi: { tone: 'bad', text: 'Aksi tidak dikenal. Tidak ada yang diubah.' },
};
/** Kilas balik halaman Request: kunci tetap dari redirect endpoint aksi dipetakan ke teks (nilai query tidak dipantulkan). */
export function requestFlash(result: string | null, error: string | null): Flash | null {
  if (error && Object.hasOwn(REQUEST_ERRORS, error)) return REQUEST_ERRORS[error]!;
  if (result && Object.hasOwn(REQUEST_RESULTS, result)) return REQUEST_RESULTS[result]!;
  return null;
}

// ---- Kotak Masuk (pesan Kontak) ----

const INBOX_RESULTS: Record<string, Flash> = {
  dibalas: { tone: 'ok', text: 'Pesan ditandai sudah dibalas.' },
  dibuka: { tone: 'ok', text: 'Pesan ditandai belum dibalas dan kembali ke antrean.' },
  dihapus: { tone: 'ok', text: 'Pesan dihapus.' },
};
const INBOX_ERRORS: Record<string, Flash> = {
  'tidak-ditemukan': { tone: 'bad', text: 'Pesan tidak ditemukan. Mungkin sudah dihapus.' },
  status: {
    tone: 'bad',
    text: 'Status pesan sudah diubah staf lain. Halaman ini menampilkan keadaan terbaru.',
  },
  izin: { tone: 'bad', text: 'Hanya Owner yang dapat menghapus pesan.' },
  aksi: { tone: 'bad', text: 'Aksi tidak dikenal. Tidak ada yang diubah.' },
};
/** Kilas balik Kotak Masuk: kunci tetap dari endpoint aksi dipetakan ke teks. */
export function inboxFlash(result: string | null, error: string | null): Flash | null {
  if (error && Object.hasOwn(INBOX_ERRORS, error)) return INBOX_ERRORS[error]!;
  if (result && Object.hasOwn(INBOX_RESULTS, result)) return INBOX_RESULTS[result]!;
  return null;
}

// ---- Jadwal dan Kuota ----

const SCHEDULE_RESULTS: Record<string, Flash> = {
  tersimpan: { tone: 'ok', text: 'Perubahan jadwal tersimpan.' },
  terbit: {
    tone: 'ok',
    text: 'Jadwal diterbitkan. Jadwal kini tampil di website dan bisa dipesan.',
  },
  tutup: {
    tone: 'ok',
    text: 'Booking ditutup. Pemesanan baru berhenti; booking yang sudah ada tidak berubah.',
  },
  buka: { tone: 'ok', text: 'Booking dibuka kembali.' },
  batal: { tone: 'ok', text: 'Jadwal dibatalkan.' },
};
const SCHEDULE_ERRORS: Record<string, Flash> = {
  'tidak-ditemukan': { tone: 'bad', text: 'Jadwal tidak ditemukan.' },
  status: {
    tone: 'bad',
    text: 'Status jadwal sudah berubah, jadi aksi tidak dijalankan. Halaman ini menampilkan keadaan terbaru.',
  },
  aktif: {
    tone: 'bad',
    text: 'Jadwal masih punya booking aktif (menunggu bayar, confirmed, atau perlu perhatian), jadi belum bisa dibatalkan. Centang "Batalkan juga semua booking aktif" untuk membatalkan semuanya dengan refund penuh, tangani dulu di Reservasi, atau pakai Tutup booking untuk menghentikan pemesanan baru.',
  },
  verifikasi: {
    tone: 'bad',
    text: 'Ada booking di jadwal ini dengan bukti pembayaran yang belum diverifikasi. Putuskan dulu di Pembayaran, lalu batalkan jadwalnya. Tidak ada yang diubah.',
  },
  alasan: {
    tone: 'bad',
    text: 'Alasan pembatalan wajib diisi (3 sampai 500 karakter). Tidak ada yang diubah.',
  },
  aksi: { tone: 'bad', text: 'Aksi tidak dikenal. Tidak ada yang diubah.' },
};
/**
 * Kilas balik halaman Jadwal: kunci tetap dari redirect dipetakan ke teks. `dibuat` memuat jumlah (`n`, `lewat`) yang
 * hanya diterima bila berupa bilangan bulat kecil; nilai query lain tidak pernah dipantulkan.
 */
export function scheduleFlash(
  result: string | null,
  error: string | null,
  counts: { n?: string | null; lewat?: string | null } = {},
): Flash | null {
  if (error && Object.hasOwn(SCHEDULE_ERRORS, error)) return SCHEDULE_ERRORS[error]!;
  if (result === 'dibuat') {
    const num = (v: string | null | undefined) => (v && /^\d{1,3}$/.test(v) ? Number(v) : 0);
    const n = num(counts.n);
    const skipped = num(counts.lewat);
    if (n < 1) return { tone: 'ok', text: 'Jadwal dibuat.' };
    return {
      tone: 'ok',
      text: `${n} jadwal dibuat${skipped > 0 ? `; ${skipped} tanggal dilewati karena sudah ada jadwal untuk paket yang sama` : ''}.`,
    };
  }
  if (result && Object.hasOwn(SCHEDULE_RESULTS, result)) return SCHEDULE_RESULTS[result]!;
  return null;
}

// ---- Destinasi ----

const DESTINATION_RESULTS: Record<string, Flash> = {
  dibuat: { tone: 'ok', text: 'Destinasi dibuat.' },
  tersimpan: { tone: 'ok', text: 'Perubahan destinasi tersimpan.' },
  dihapus: { tone: 'ok', text: 'Destinasi dihapus.' },
};
const DESTINATION_ERRORS: Record<string, Flash> = {
  'tidak-ditemukan': { tone: 'bad', text: 'Destinasi tidak ditemukan atau sudah dihapus.' },
  dipakai: {
    tone: 'bad',
    text: 'Destinasi masih dipakai paket trip, jadi belum bisa dihapus. Lepaskan dari paketnya dulu.',
  },
  aksi: { tone: 'bad', text: 'Aksi tidak dikenal. Tidak ada yang diubah.' },
};
/** Kilas balik halaman Destinasi: kunci tetap dari redirect dipetakan ke teks (nilai query tidak dipantulkan). */
export function destinationFlash(result: string | null, error: string | null): Flash | null {
  if (error && Object.hasOwn(DESTINATION_ERRORS, error)) return DESTINATION_ERRORS[error]!;
  if (result && Object.hasOwn(DESTINATION_RESULTS, result)) return DESTINATION_RESULTS[result]!;
  return null;
}

// ---- Dokumentasi ----

const DOC_RESULTS: Record<string, Flash> = {
  dibuat: { tone: 'ok', text: 'Dokumentasi ditambahkan.' },
  tersimpan: { tone: 'ok', text: 'Perubahan dokumentasi tersimpan.' },
  tampil: { tone: 'ok', text: 'Dokumentasi tampil di halaman Dokumentasi situs.' },
  draf: { tone: 'ok', text: 'Dokumentasi dijadikan draf dan tidak tampil di situs.' },
  disembunyikan: { tone: 'ok', text: 'Dokumentasi disembunyikan dari situs.' },
  dihapus: { tone: 'ok', text: 'Dokumentasi dihapus. Fotonya tetap ada di Pustaka Media.' },
};
const DOC_ERRORS: Record<string, Flash> = {
  'tidak-ditemukan': { tone: 'bad', text: 'Dokumentasi tidak ditemukan atau sudah dihapus.' },
  status: {
    tone: 'bad',
    text: 'Status dokumentasi sudah berubah. Muat ulang halaman untuk melihat keadaan terbaru.',
  },
  aksi: { tone: 'bad', text: 'Aksi tidak dikenal. Tidak ada yang diubah.' },
};
/** Kilas balik halaman Dokumentasi: kunci tetap dari redirect dipetakan ke teks (nilai query tidak dipantulkan). */
export function docFlash(result: string | null, error: string | null): Flash | null {
  if (error && Object.hasOwn(DOC_ERRORS, error)) return DOC_ERRORS[error]!;
  if (result && Object.hasOwn(DOC_RESULTS, result)) return DOC_RESULTS[result]!;
  return null;
}

// ---- Paket Trip ----

const TRIP_RESULTS: Record<string, Flash> = {
  dibuat: {
    tone: 'ok',
    text: 'Paket dibuat. Tambahkan jadwal agar Open Trip bisa dipesan.',
  },
  tersimpan: { tone: 'ok', text: 'Perubahan paket tersimpan.' },
  dihapus: { tone: 'ok', text: 'Paket dihapus.' },
  foto: { tone: 'ok', text: 'Foto paket diperbarui. Foto pertama menjadi sampul di situs.' },
  'wl-dihapus': {
    tone: 'ok',
    text: 'Pendaftar dihapus dari daftar Beri tahu saya. Ia tidak akan menerima pemberitahuan untuk paket ini.',
  },
};
const TRIP_ERRORS: Record<string, Flash> = {
  'tidak-ditemukan': { tone: 'bad', text: 'Paket tidak ditemukan atau sudah dihapus.' },
  jadwal: {
    tone: 'bad',
    text: 'Paket masih punya jadwal, jadi belum bisa dihapus. Ubah statusnya menjadi Draf bila ingin menyembunyikannya dari situs.',
  },
  aksi: { tone: 'bad', text: 'Aksi tidak dikenal. Tidak ada yang diubah.' },
  foto: { tone: 'bad', text: 'Foto tidak ditemukan atau sudah dilepas. Tidak ada yang diubah.' },
  'foto-ada': { tone: 'bad', text: 'Foto itu sudah ada di galeri paket ini.' },
  'wl-tidak-ada': {
    tone: 'bad',
    text: 'Pendaftar itu sudah tidak ada di daftar. Tidak ada yang diubah.',
  },
};
/** Kilas balik halaman Paket Trip: kunci tetap dari redirect dipetakan ke teks (nilai query tidak dipantulkan). */
export function tripFlash(result: string | null, error: string | null): Flash | null {
  if (error && Object.hasOwn(TRIP_ERRORS, error)) return TRIP_ERRORS[error]!;
  if (result && Object.hasOwn(TRIP_RESULTS, result)) return TRIP_RESULTS[result]!;
  return null;
}

const STAFF_RESULTS: Record<string, Flash> = {
  dinonaktifkan: {
    tone: 'ok',
    text: 'Pengguna dinonaktifkan dan langsung keluar dari semua perangkat. Riwayat perubahannya tetap tersimpan.',
  },
  diaktifkan: {
    tone: 'ok',
    text: 'Pengguna diaktifkan lagi. Ia bisa masuk dengan kata sandi dan 2FA yang sama.',
  },
  reset2fa: {
    tone: 'ok',
    text: '2FA direset. Pengguna itu keluar dari semua perangkat dan wajib mengaktifkan autentikator baru saat masuk berikutnya.',
  },
  'peran-owner': {
    tone: 'ok',
    text: 'Peran diubah menjadi Owner. Izin baru berlaku pada permintaan berikutnya.',
  },
  'peran-admin': {
    tone: 'ok',
    text: 'Peran diubah menjadi Admin Operasional. Pengguna itu keluar dari semua perangkat dan masuk lagi dengan izin baru.',
  },
  'akses-ditolak': { tone: 'ok', text: 'Permintaan akses ditolak. Pemohon tidak diberi tahu.' },
  dibatalkan: {
    tone: 'ok',
    text: 'Undangan dibatalkan. Tautan yang sudah dikirim tidak berlaku lagi.',
  },
};
const STAFF_ERRORS: Record<string, Flash> = {
  'tidak-ditemukan': { tone: 'bad', text: 'Pengguna tidak ditemukan.' },
  status: {
    tone: 'bad',
    text: 'Status pengguna sudah berubah. Muat ulang halaman untuk melihat keadaan terbaru.',
  },
  diri: { tone: 'bad', text: 'Anda tidak bisa mengubah akun Anda sendiri dari halaman ini.' },
  izin: { tone: 'bad', text: 'Hanya Owner aktif yang bisa mengubah peran. Tidak ada yang diubah.' },
  owner: { tone: 'bad', text: 'Akun Owner tidak bisa diubah dari halaman ini.' },
  aksi: { tone: 'bad', text: 'Aksi tidak dikenal. Tidak ada yang diubah.' },
};
/** Kilas balik halaman Pengguna dan Peran: kunci tetap dipetakan ke teks (nilai query tidak dipantulkan). */
export function staffFlash(result: string | null, error: string | null): Flash | null {
  if (error && Object.hasOwn(STAFF_ERRORS, error)) return STAFF_ERRORS[error]!;
  if (result && Object.hasOwn(STAFF_RESULTS, result)) return STAFF_RESULTS[result]!;
  return null;
}
