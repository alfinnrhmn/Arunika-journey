import { formatDateShort, formatDuration, formatRupiah } from '../../../lib/format';
import { formatWib } from '../../booking/status/lib';
import type {
  LookupBooking,
  ProposalView,
  QuoteRequestRow,
  RequestLookupView,
} from '../../../content/private-proposal';

/**
 * Pembantu tampilan Proposal Review dan hasil permintaan di Cek Status. Hanya format dan pemetaan teks:
 * status, harga, DP, dan masa berlaku datang dari server (lihat src/content/private-proposal.ts).
 */

/** Keadaan halaman proposal. `closed` untuk permintaan yang ditolak atau sudah menjadi booking. */
export type ProposalKind = 'review' | 'revision' | 'approved' | 'expired' | 'closed';

export function proposalKind(view: ProposalView, now: Date = new Date()): ProposalKind {
  const { request, proposal } = view;
  // Sudah jadi booking: halaman menawarkan jalan ke pembayaran DP, bukan lagi "menunggu tautan" (status proposalnya tetap approved).
  if (request.status === 'converted') return 'closed';
  if (proposal.status === 'approved' || request.status === 'approved') return 'approved';
  // Masa berlaku lewat tetapi housekeeping belum menandai permintaan: tetap tampil kedaluwarsa dan tanpa tombol.
  if (request.status === 'proposal_sent' && proposal.validUntil <= now) return 'expired';
  switch (request.status) {
    case 'expired':
      return 'expired';
    case 'revision_requested':
      return 'revision';
    case 'proposal_sent':
      return 'review';
    default:
      return 'closed';
  }
}

/** "Sen, 23 Nov 2026" (WIB). */
export const dateText = (date: Date): string => formatWib(date).date;
/** "Sen, 23 Nov 2026 pukul 14.20 WIB". */
export const dateTimeText = (date: Date): string => formatWib(date).full;

const SHORT = /^(\S+), (\d+) (\S+) (\d{4})$/;
const DAY_NAMES: Record<string, string> = {
  Min: 'Minggu',
  Sen: 'Senin',
  Sel: 'Selasa',
  Rab: 'Rabu',
  Kam: 'Kamis',
  Jum: 'Jumat',
  Sab: 'Sabtu',
};

/** ("2026-12-19", "2026-12-21") -> "19 sampai 21 Des 2026"; lintas bulan menyebut keduanya. */
export function rangeText(start: string | null, end: string | null): string {
  if (!start) return 'Tanggal fleksibel';
  const a = SHORT.exec(formatDateShort(start));
  const b = end ? SHORT.exec(formatDateShort(end)) : null;
  if (!a) return start;
  if (!b || (a[2] === b[2] && a[3] === b[3] && a[4] === b[4])) return `${a[2]} ${a[3]} ${a[4]}`;
  if (a[3] === b[3] && a[4] === b[4]) return `${a[2]} sampai ${b[2]} ${b[3]} ${b[4]}`;
  return `${a[2]} ${a[3]} sampai ${b[2]} ${b[3]} ${b[4]}`;
}

/** ("2026-12-19", "2026-12-21") -> "Sabtu sampai Senin". */
export function weekdayRange(start: string | null, end: string | null): string | null {
  if (!start || !end) return null;
  const a = SHORT.exec(formatDateShort(start));
  const b = SHORT.exec(formatDateShort(end));
  if (!a || !b) return null;
  return `${DAY_NAMES[a[1]!] ?? a[1]} sampai ${DAY_NAMES[b[1]!] ?? b[1]}`;
}

export function durationText(request: QuoteRequestRow): string {
  const days = request.durationDays;
  return days ? formatDuration(days, Math.max(0, days - 1)) : 'Durasi fleksibel';
}

export const peopleText = (n: number): string => `${n} orang`;

/** Lencana hasil Cek Status menurut status permintaan; selalu teks, tidak hanya warna. */
export const REQUEST_BADGE: Record<
  QuoteRequestRow['status'],
  { label: string; tone: 'ok' | 'pending' | 'full' | 'outline' | 'default' }
> = {
  pending_review: { label: 'Menunggu ditinjau', tone: 'outline' },
  in_progress: { label: 'Sedang disusun', tone: 'outline' },
  proposal_sent: { label: 'Proposal siap ditinjau', tone: 'pending' },
  revision_requested: { label: 'Revisi diminta', tone: 'pending' },
  approved: { label: 'Disetujui', tone: 'ok' },
  expired: { label: 'Kedaluwarsa', tone: 'full' },
  declined: { label: 'Tidak dilanjutkan', tone: 'outline' },
  converted: { label: 'Sudah menjadi booking', tone: 'ok' },
};

export interface TrackItem {
  state: 'done' | 'current' | 'todo';
  when: string;
  title: string;
  desc: string;
}

/** Linimasa hasil Cek Status; langkah dan tanggalnya hanya dari data baris. */
export function lookupTrack(view: RequestLookupView): TrackItem[] {
  const { request, proposal } = view;
  const received: TrackItem = {
    state: 'done',
    when: `Selesai, ${dateText(request.createdAt)}`,
    title: 'Permintaan diterima',
    desc: `Nomor ${request.code} tercatat dan dibaca tim kami.`,
  };
  const sent = proposal?.sentAt
    ? `Proposal versi ${proposal.version} sudah dikirim.`
    : 'Proposal Anda sedang disusun.';
  switch (request.status) {
    case 'pending_review':
    case 'in_progress':
      return [
        received,
        {
          state: 'current',
          when: 'Sedang berjalan',
          title: 'Admin meninjau',
          desc: 'Kebutuhan Anda sedang dibaca dan disusun menjadi proposal.',
        },
        {
          state: 'todo',
          when: 'Berikutnya',
          title: 'Proposal dikirim',
          desc: 'Itinerary, fasilitas, dan harga final siap Anda tinjau. Belum ada pembayaran.',
        },
      ];
    case 'proposal_sent':
      return [
        received,
        {
          state: 'done',
          when: proposal?.sentAt ? dateText(proposal.sentAt) : 'Selesai',
          title: 'Proposal dikirim',
          desc: sent,
        },
        {
          state: 'current',
          when: 'Menunggu Anda',
          title: 'Persetujuan Anda',
          desc: 'Setujui proposal atau minta revisi sebelum masa berlaku habis.',
        },
        {
          state: 'todo',
          when: 'Setelah Anda menyetujui',
          title: 'Pembayaran DP',
          desc: 'Admin mengirim tautan pembayaran DP. Belum ada pembayaran sebelum Anda menyetujui.',
        },
      ];
    case 'revision_requested':
      return [
        received,
        {
          state: 'done',
          when: proposal?.sentAt ? dateText(proposal.sentAt) : 'Selesai',
          title: 'Proposal dikirim',
          desc: sent,
        },
        {
          state: 'current',
          when: 'Sedang berjalan',
          title: 'Revisi dikerjakan',
          desc: 'Permintaan revisi Anda sudah kami terima. Versi baru dikirim setelah selesai.',
        },
        {
          state: 'todo',
          when: 'Berikutnya',
          title: 'Persetujuan Anda',
          desc: 'Anda meninjau versi baru. Belum ada pembayaran sebelum Anda menyetujui.',
        },
      ];
    case 'approved':
      return [
        received,
        {
          state: 'done',
          when: proposal?.sentAt ? dateText(proposal.sentAt) : 'Selesai',
          title: 'Proposal dikirim',
          desc: sent,
        },
        {
          state: 'done',
          when: proposal?.approvedAt ? dateText(proposal.approvedAt) : 'Selesai',
          title: 'Proposal disetujui',
          desc: 'Persetujuan Anda sudah tercatat.',
        },
        {
          state: 'current',
          when: 'Menunggu tautan DP',
          title: 'Pembayaran DP',
          desc: 'Admin mengirim tautan pembayaran DP. Belum ada pembayaran yang dilakukan.',
        },
      ];
    case 'expired':
      return [
        received,
        {
          state: 'done',
          when: proposal?.sentAt ? dateText(proposal.sentAt) : 'Selesai',
          title: 'Proposal dikirim',
          desc: sent,
        },
        {
          state: 'current',
          when: proposal ? `Berlaku hingga ${dateText(proposal.validUntil)}` : 'Kedaluwarsa',
          title: 'Masa berlaku lewat',
          desc: 'Harga dan ketersediaan pada proposal ini tidak berlaku lagi. Kami bisa menyusun proposal baru.',
        },
      ];
    case 'declined':
      return [received];
    case 'converted':
      return convertedTrack(view, received, sent);
  }
}

/**
 * Linimasa setelah admin membuat booking dan tagihan DP: langkah terakhir yang masih berjalan menunjukkan apa
 * yang harus dilakukan pelanggan (bayar, tunggu verifikasi, atau unggah ulang bukti).
 */
function convertedTrack(view: RequestLookupView, received: TrackItem, sent: string): TrackItem[] {
  const { proposal, booking } = view;
  const head: TrackItem[] = [
    received,
    {
      state: 'done',
      when: proposal?.sentAt ? dateText(proposal.sentAt) : 'Selesai',
      title: 'Proposal dikirim',
      desc: sent,
    },
    {
      state: 'done',
      when: proposal?.approvedAt ? dateText(proposal.approvedAt) : 'Selesai',
      title: 'Proposal disetujui',
      desc: 'Persetujuan Anda sudah tercatat.',
    },
    {
      state: 'done',
      when: 'Selesai',
      title: 'Booking dan tagihan DP dibuat',
      desc: booking
        ? `Booking ${booking.code} dibuat dari proposal yang Anda setujui.`
        : 'Tim kami sudah membuat booking dari proposal yang Anda setujui.',
    },
  ];
  if (!booking) return head;
  const dp = formatRupiah(booking.dpAmount);
  const by = booking.holdExpiresAt ? ` sebelum ${dateTimeText(booking.holdExpiresAt)}` : '';
  const confirmed = booking.status === 'confirmed' || booking.status === 'completed';
  if (confirmed || booking.dp === 'paid') {
    return [
      ...head,
      {
        state: 'done',
        when: 'Selesai',
        title: 'DP terverifikasi',
        desc: `Pembayaran DP ${dp} sudah kami terima dan verifikasi.`,
      },
      {
        state: confirmed ? 'done' : 'current',
        when: confirmed ? 'Selesai' : 'Sedang berjalan',
        title: 'Reservasi Confirmed',
        desc: confirmed
          ? 'Reservasi Anda sudah dikonfirmasi. Detail ada di halaman pesanan.'
          : 'Tim kami memproses konfirmasi reservasi Anda.',
      },
    ];
  }
  if (booking.status !== 'pending_payment') {
    return [
      ...head,
      {
        state: 'current',
        when: 'Tidak aktif',
        title: 'Tagihan DP tidak aktif',
        desc: 'Booking ini sudah tidak menunggu pembayaran. Hubungi tim kami bila Anda masih ingin melanjutkan.',
      },
    ];
  }
  const pay: TrackItem =
    booking.dp === 'verifying'
      ? {
          state: 'current',
          when: 'Sedang diverifikasi',
          title: 'Bukti transfer diperiksa',
          desc: 'Bukti transfer DP sudah kami terima. Tim kami memeriksanya dan mengabari lewat email.',
        }
      : booking.dp === 'rejected'
        ? {
            state: 'current',
            when: 'Perlu tindakan Anda',
            title: 'Bukti transfer ditolak',
            desc: `Buka halaman pembayaran, lalu unggah ulang bukti transfer yang benar${by}.`,
          }
        : {
            state: 'current',
            when: 'Menunggu Anda',
            title: 'Bayar DP',
            desc: `Transfer DP ${dp}${by}, lalu unggah bukti transfer di halaman pembayaran.`,
          };
  return [
    ...head,
    pay,
    {
      state: 'todo',
      when: 'Setelah DP terverifikasi',
      title: 'Reservasi Confirmed',
      desc: 'Status berubah menjadi Confirmed dan detail keberangkatan dikirim.',
    },
  ];
}

/** Baris "Pembayaran" di hasil Cek Status untuk permintaan yang sudah menjadi booking. */
export function paymentRowText(booking: LookupBooking): string {
  const dp = formatRupiah(booking.dpAmount);
  if (booking.status === 'confirmed' || booking.status === 'completed' || booking.dp === 'paid') {
    return `DP ${dp} sudah terverifikasi`;
  }
  if (booking.status !== 'pending_payment') return 'Tagihan DP tidak aktif';
  if (booking.dp === 'verifying') return `Bukti transfer DP ${dp} sedang diperiksa`;
  if (booking.dp === 'rejected') return `Bukti transfer ditolak, unggah ulang. DP ${dp}`;
  return `Menunggu pembayaran DP ${dp}`;
}

/** Alamat unduh PDF proposal (dibuat server); null untuk data contoh yang tidak punya rute PDF. */
export const proposalPdfHref = (view: ProposalView): string | null =>
  view.sample ? null : `/private-trip/proposal/${view.request.code}/proposal.pdf`;
