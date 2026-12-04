import { BUSINESS } from '../../content/business';
import type { ProposalView } from '../../content/private-proposal';
import { formatDateShort, formatRupiah } from '../../lib/format';
import { COLORS, PdfBuilder } from '../../server/pdf/layout';
import { durationText, proposalKind, rangeText } from '../../components/private-trip/proposal/lib';
import { wibStamp } from './common';

/**
 * Proposal Private Trip (PDF): isi yang sama dengan halaman proposal (ringkasan, itinerary, fasilitas, penginapan,
 * harga, syarat). Harga, DP, dan pelunasan datang dari server (ProposalView); tidak ada hitungan baru di sini.
 */

const STATE = {
  review: {
    label: 'Menunggu persetujuan',
    note: (v: ProposalView) =>
      `Berlaku hingga ${dateOf(v.proposal.validUntil)}. Setujui atau minta revisi di halaman proposal.`,
  },
  revision: {
    label: 'Revisi diminta',
    note: () => 'Tim kami sedang menyiapkan versi baru sesuai permintaan Anda.',
  },
  approved: {
    label: 'Disetujui',
    note: (v: ProposalView) =>
      v.proposal.approvedAt
        ? `Disetujui ${wibStamp(v.proposal.approvedAt)}.`
        : 'Proposal sudah disetujui.',
  },
  expired: {
    label: 'Kedaluwarsa',
    note: () => 'Masa berlaku proposal ini sudah lewat. Hubungi tim kami untuk proposal baru.',
  },
  closed: {
    label: 'Ditutup',
    note: () => 'Permintaan ini sudah ditutup atau sudah menjadi booking.',
  },
} as const;

const dateOf = (d: Date) => {
  const s = new Date(d.getTime() + 7 * 3_600_000);
  return formatDateShort(s.toISOString().slice(0, 10));
};

export const proposalFilename = (code: string, version: number) =>
  `Proposal-${code}-v${version}.pdf`;

export async function proposalPdf(
  view: ProposalView,
  opts: { siteUrl: string; now?: Date },
): Promise<Uint8Array> {
  const { request: r, proposal: p, content: c, dp } = view;
  const now = opts.now ?? new Date();
  const site = opts.siteUrl.replace(/\/+$/, '');
  const pdf = await PdfBuilder.create({
    title: `Proposal ${r.code} versi ${p.version}`,
    subject: `Proposal Private Trip ${r.destination ?? ''}`.trim(),
    footer: `${r.code} · Proposal versi ${p.version} · ${BUSINESS.brand}. Harga sudah termasuk PPN.`,
    now,
  });
  pdf.masthead(
    `${c.title} ${c.titleEm}`.trim() || 'Proposal Private Trip',
    `Nomor permintaan ${r.code} · proposal versi ${p.version} · dibuat ${wibStamp(now)}`,
  );
  const kind = proposalKind(view, now);
  pdf.callout(`Status: ${STATE[kind].label}`, formatRupiah(p.priceTotal), STATE[kind].note(view));

  if (c.customerNote) {
    pdf.section('Catatan dari tim');
    pdf.text(c.customerNote);
  }

  pdf.section('Ringkasan perjalanan');
  pdf.rows([
    [
      'Destinasi',
      [r.destination ?? 'Tujuan belum ditentukan', c.destinationNote].filter(Boolean).join('. '),
    ],
    ['Durasi', [durationText(r), c.paceNote].filter(Boolean).join('. ')],
    ['Peserta', `${r.participants} orang`],
    ['Tanggal', rangeText(r.startDate, r.endDate)],
    ['Proposal berlaku hingga', dateOf(p.validUntil)],
  ]);

  if (c.itinerary.length > 0) {
    pdf.section('Itinerary');
    for (const day of c.itinerary) {
      pdf.ensure(60);
      pdf.space(4);
      pdf.text(`Hari ${day.dayNo}${day.date ? ` · ${formatDateShort(day.date)}` : ''}`, {
        size: 8.5,
        font: 'bold',
        color: COLORS.dawn,
      });
      pdf.text(day.title, { size: 13, font: 'serif', after: 2 });
      if (day.items.length) {
        pdf.table(
          [
            { label: 'Waktu', weight: 1.2 },
            { label: 'Kegiatan', weight: 3 },
            { label: 'Keterangan', weight: 5 },
          ],
          day.items.map((it) => ({ cells: [it.time || '-', it.title, it.detail || '-'] })),
          { size: 9 },
        );
      }
      pdf.space(6);
    }
  }

  if (c.included.length || c.excluded.length) {
    pdf.section('Termasuk dan tidak termasuk');
    if (c.included.length) {
      pdf.text('Termasuk', { font: 'bold', size: 9.5, after: 2 });
      for (const t of c.included) pdf.text(`•  ${t}`, { size: 9.5, indent: 8 });
      pdf.space(6);
    }
    if (c.excluded.length) {
      pdf.text('Tidak termasuk', { font: 'bold', size: 9.5, after: 2 });
      for (const t of c.excluded) pdf.text(`•  ${t}`, { size: 9.5, indent: 8 });
    }
  }

  if (c.stays.length) {
    pdf.section('Penginapan');
    for (const s of c.stays) {
      pdf.ensure(48);
      if (s.kicker) pdf.text(s.kicker, { size: 8.5, font: 'bold' });
      pdf.text(s.name, { size: 12, font: 'serif' });
      if (s.description) pdf.text(s.description, { size: 9.5 });
      if (s.facts) pdf.text(s.facts, { size: 9 });
      pdf.space(8);
    }
  }

  pdf.section('Harga');
  pdf.table(
    [
      { label: 'Rincian', weight: 6 },
      { label: 'Jumlah', weight: 2.4, align: 'right' },
    ],
    [
      ...c.priceLines.map((l) => ({ cells: [l.label, formatRupiah(l.amount)] })),
      {
        cells: [`Total harga final · ${r.participants} orang`, formatRupiah(p.priceTotal)],
        strong: true,
      },
    ],
  );
  pdf.text(
    `Harga sudah termasuk PPN. Basis hitung: ${c.priceBasis ?? 'harga total untuk seluruh rombongan'}.`,
    { size: 8.5, after: 6 },
  );
  pdf.rows([
    ['DP saat booking', formatRupiah(dp.amount)],
    ['Pelunasan', formatRupiah(dp.balance)],
  ]);

  pdf.section('Syarat dan kebijakan');
  pdf.text('Ketentuan pembayaran', { font: 'bold', size: 9.5, after: 2 });
  pdf.text(
    `DP ${formatRupiah(dp.amount)} dibayar saat booking, sisa ${formatRupiah(dp.balance)} dilunasi sebelum berangkat. Metode pembayaran dan batas pelunasan: ${c.settlementNote || 'transfer bank, paling lambat 7 hari sebelum tanggal mulai'}.`,
    { size: 9.5, after: 8 },
  );
  pdf.text('Pembatalan dan refund', { font: 'bold', size: 9.5, after: 2 });
  pdf.text(
    `Mengikuti Kebijakan Pembatalan dan Refund yang berlaku saat Anda menyetujui proposal ini (${site}/legal/pembatalan-refund), dihitung dari tanggal mulai perjalanan.`,
    { size: 9.5, after: 8 },
  );
  pdf.text('Perubahan itinerary', { font: 'bold', size: 9.5, after: 2 });
  pdf.text(
    'Perubahan setelah persetujuan dibahas dengan admin dan dapat memengaruhi harga. Perubahan yang menambah biaya dikirim sebagai proposal revisi dan baru berlaku setelah Anda menyetujuinya.',
    { size: 9.5 },
  );

  pdf.section('Kontak');
  pdf.rows([
    ['WhatsApp', `${BUSINESS.whatsapp.display} (${BUSINESS.serviceHours})`],
    ['Email', BUSINESS.email],
    ['Halaman proposal', `${site}/private-trip/proposal/${r.code}`],
  ]);
  return pdf.finish();
}
