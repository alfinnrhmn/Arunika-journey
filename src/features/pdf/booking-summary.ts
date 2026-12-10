import { eq } from 'drizzle-orm';
import { BUSINESS } from '../../content/business';
import { formatDateShort, formatRupiah } from '../../lib/format';
import type { Executor } from '../../server/db/codes';
import { bookings } from '../../server/db/schema';
import { PdfBuilder } from '../../server/pdf/layout';
import { bookingViewById, type BookingView } from '../booking/status';
import { getBookingSettings, type ManualAccount } from '../booking/settings';
import { LEGAL_DOCS, LEGAL_TYPES, versionLabel } from '../legal';
import { wibStamp } from './common';

/**
 * Ringkasan reservasi (PDF) untuk pemesan dan staf: detail perjalanan, peserta, rincian harga, pembayaran, dan
 * versi dokumen legal yang disetujui. Hanya untuk booking yang sudah sah (Confirmed atau Selesai) supaya PDF tidak
 * bisa dipakai sebagai "bukti" reservasi yang belum dibayar. Semua angka dari server (BookingView); tidak ada
 * hitungan baru di sini.
 */
export const SUMMARY_STATUSES = ['confirmed', 'completed'] as const;
export const summaryAvailable = (status: string) =>
  (SUMMARY_STATUSES as readonly string[]).includes(status);

export interface BookingSummaryInput {
  view: BookingView;
  legal: { terms: number; privacy: number; refund: number; acceptedAt: string } | null;
  accounts: ManualAccount[];
  siteUrl: string;
  now?: Date;
}

const KIND = { adult: 'Dewasa', child: 'Anak', infant: 'Bayi' } as const;
const party = (a: number, c: number) => (c > 0 ? `${a} dewasa, ${c} anak` : `${a} dewasa`);

/** Data ringkasan menurut id booking; null bila tidak ada atau belum sah. */
export async function loadBookingSummary(
  db: Executor,
  bookingId: string,
  siteUrl: string,
): Promise<BookingSummaryInput | null> {
  const view = await bookingViewById(db, bookingId);
  if (!view || !summaryAvailable(view.status)) return null;
  const [row] = await db
    .select({ legal: bookings.legalAcceptance })
    .from(bookings)
    .where(eq(bookings.id, bookingId));
  const accounts =
    view.restAmount > 0 ? (await getBookingSettings(db)).manualAccounts : ([] as ManualAccount[]);
  return { view, legal: row?.legal ?? null, accounts, siteUrl };
}

export const summaryFilename = (code: string) => `Ringkasan-${code}.pdf`;

export async function bookingSummaryPdf(input: BookingSummaryInput): Promise<Uint8Array> {
  const { view: v, legal, accounts } = input;
  const now = input.now ?? new Date();
  const site = input.siteUrl.replace(/\/+$/, '');
  const pdf = await PdfBuilder.create({
    title: `Ringkasan Reservasi ${v.code}`,
    subject: `Ringkasan reservasi ${v.trip.title}`,
    footer: `${v.code} · Ringkasan Reservasi · ${BUSINESS.brand}. Dokumen dibuat otomatis, bukan faktur pajak.`,
    now,
  });
  pdf.masthead('Ringkasan Reservasi', `Kode booking ${v.code} · dibuat ${wibStamp(now)}`);

  const done = v.status === 'completed';
  pdf.callout(
    'Status',
    done ? 'Selesai' : 'Confirmed',
    done
      ? 'Perjalanan sudah selesai. Terima kasih telah bepergian bersama kami.'
      : 'Reservasi sah. Sebutkan kode booking ini kepada pemandu saat berkumpul.',
    'ok',
  );

  pdf.section('Detail perjalanan');
  const rows: [string, string][] = [
    ['Trip', v.trip.title],
    ['Jenis', v.type === 'private' ? 'Private Trip' : 'Open Trip'],
  ];
  if (v.schedule.departureDate) rows.push(['Berangkat', formatDateShort(v.schedule.departureDate)]);
  if (v.schedule.returnDate) rows.push(['Kembali', formatDateShort(v.schedule.returnDate)]);
  if (v.type !== 'private') {
    rows.push([
      'Titik kumpul',
      v.trip.meetingPoint?.trim() || 'Dikabari tim lewat email sebelum berangkat',
    ]);
  }
  rows.push(['Peserta', party(v.adults, v.children)]);
  rows.push(['Pemesan', `${v.contactName} · ${v.contactEmail}`]);
  pdf.rows(rows);

  if (v.participants.length > 0) {
    pdf.section('Daftar peserta');
    pdf.table(
      [
        { label: 'No', weight: 0.6 },
        { label: 'Nama lengkap', weight: 4 },
        { label: 'Kategori', weight: 1.4 },
        { label: 'Catatan', weight: 4 },
      ],
      v.participants.map((p, i) => ({
        cells: [String(i + 1), p.fullName, KIND[p.kind], p.specialNeeds ?? '-'],
      })),
    );
  }

  pdf.section('Rincian harga');
  const lines = v.priceLines.length
    ? v.priceLines
    : [{ label: v.trip.title, qty: 1, unitPrice: v.totalAmount, amount: v.totalAmount }];
  pdf.table(
    [
      { label: 'Item', weight: 5 },
      { label: 'Jumlah', weight: 1.2, align: 'right' },
      { label: 'Harga satuan', weight: 2.2, align: 'right' },
      { label: 'Subtotal', weight: 2.2, align: 'right' },
    ],
    [
      ...lines.map((l) => ({
        cells: [l.label, String(l.qty), formatRupiah(l.unitPrice), formatRupiah(l.amount)],
      })),
      { cells: ['Total', '', '', formatRupiah(v.totalAmount)], strong: true },
    ],
  );
  pdf.text('Harga sudah termasuk PPN.', { size: 8.5, after: 0 });

  pdf.section('Pembayaran');
  const pay: [string, string][] = [
    [`DP (${v.dpPercent}%)`, formatRupiah(v.dpAmount)],
    ['Sudah dibayar', formatRupiah(v.paidAmount)],
  ];
  if (v.balanceStatus === 'paid' || v.restAmount <= 0) pay.push(['Pelunasan', 'Lunas']);
  else {
    const due = v.balanceDueDate ? formatDateShort(v.balanceDueDate) : null;
    pay.push([
      'Sisa pelunasan',
      `${formatRupiah(v.restAmount)}${
        v.balanceStatus === 'overdue'
          ? ` · melewati jatuh tempo${due ? ` (${due})` : ''}`
          : due
            ? ` · paling lambat ${due}`
            : ' · batas akan diinformasikan tim'
      }`,
    ]);
  }
  if (v.refund) {
    const state = {
      pending_approval: 'menunggu persetujuan',
      approved: 'disetujui, menunggu transfer',
      processed: 'sudah ditransfer',
      rejected: 'ditolak',
    }[v.refund.state];
    pay.push(['Refund', `${formatRupiah(v.refund.amount)} · ${state}`]);
  }
  pay.push(['Metode', 'Transfer bank']);
  pdf.rows(pay);
  if (v.restAmount > 0 && accounts.length > 0) {
    pdf.space(4);
    pdf.text(
      'Transfer pelunasan ke salah satu rekening berikut, lalu unggah bukti di halaman pesanan:',
      {
        size: 9.5,
        after: 2,
      },
    );
    for (const a of accounts) {
      pdf.text(`${a.bank} ${a.number} a.n. ${a.holder}`, { size: 9.5, font: 'bold', indent: 10 });
    }
  }

  pdf.section('Ketentuan yang disetujui');
  if (legal) {
    pdf.text(
      `Pemesan menyetujui dokumen berikut pada ${wibStamp(new Date(legal.acceptedAt))}. Teks setiap versi tetap bisa dibaca di alamat di bawah.`,
      { size: 9.5, after: 4 },
    );
    pdf.rows(
      LEGAL_TYPES.map((t) => [
        `${LEGAL_DOCS[t].title} versi ${versionLabel(legal[t])}`,
        `${site}/legal/${LEGAL_DOCS[t].slug}?versi=${legal[t]}`,
      ]),
      { size: 9 },
    );
  } else {
    pdf.text(
      `Reservasi ini dicatat oleh tim kami. Ketentuan yang berlaku: ${LEGAL_TYPES.map((t) => LEGAL_DOCS[t].title).join(', ')} di ${site}/legal.`,
      { size: 9.5 },
    );
  }

  pdf.section('Kontak');
  pdf.rows([
    ['WhatsApp', `${BUSINESS.whatsapp.display} (${BUSINESS.serviceHours})`],
    ['Email', BUSINESS.email],
    ['Darurat selama trip', BUSINESS.emergencyContact],
    ['Halaman pesanan', `${site}/pesanan/${v.code}`],
  ]);
  return pdf.finish();
}
