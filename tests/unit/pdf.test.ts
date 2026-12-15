import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { PdfBuilder, pdfText } from '../../src/server/pdf/layout';
import {
  bookingSummaryPdf,
  summaryAvailable,
  summaryFilename,
  type BookingSummaryInput,
} from '../../src/features/pdf/booking-summary';
import { proposalFilename, proposalPdf } from '../../src/features/pdf/proposal';
import type { ProposalView } from '../../src/content/private-proposal';
import type { BookingView } from '../../src/features/booking/status';

/** Teks yang tercetak di PDF: buka setiap aliran (Flate), ambil string hex operator Tj. */
function printedText(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes).toString('latin1');
  const out: string[] = [];
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    const chunk = Buffer.from(raw.slice(start, end), 'latin1');
    let body: string;
    try {
      body = inflateSync(chunk).toString('latin1');
    } catch {
      continue;
    }
    for (const t of body.matchAll(/<([0-9A-Fa-f]*)> Tj/g)) {
      out.push(Buffer.from(t[1]!, 'hex').toString('latin1'));
    }
  }
  return out.join('\n');
}

const NOW = new Date('2026-12-04T03:15:00Z');

const view = (over: Partial<BookingView> = {}): BookingView => ({
  id: '01a00000-0000-7000-8000-000000000001',
  code: 'ARJ-2612-0042',
  type: 'open',
  status: 'confirmed',
  balanceStatus: 'due',
  balanceDueDate: '2026-12-12',
  paidAmount: 1_050_000,
  restAmount: 2_450_000,
  balancePayment: null,
  cancelRequestedAt: null,
  refund: null,
  contactName: 'Nadia Kartika Putri',
  contactEmail: 'nadia@uji.example',
  adults: 2,
  children: 0,
  seatCount: 2,
  priceLines: [{ label: 'Dewasa', qty: 2, unitPrice: 1_750_000, amount: 3_500_000 }],
  totalAmount: 3_500_000,
  dpPercent: 30,
  dpAmount: 1_050_000,
  holdExpiresAt: null,
  trip: {
    title: 'Bromo Sunrise → Kawah Ijen',
    slug: 'bromo',
    meetingPoint: 'Stasiun Malang',
    destination: 'Bromo',
  },
  schedule: { id: 's', departureDate: '2026-12-19', returnDate: '2026-12-21' },
  participants: [
    { fullName: 'Nadia Kartika Putri', kind: 'adult', specialNeeds: null },
    { fullName: 'Şükrü Öztürk', kind: 'adult', specialNeeds: 'Vegetarian' },
  ],
  payment: null,
  ...over,
});

const input = (over: Partial<BookingSummaryInput> = {}): BookingSummaryInput => ({
  view: view(),
  legal: { terms: 2, privacy: 1, refund: 1, acceptedAt: '2026-12-01T05:00:00.000Z' },
  accounts: [{ bank: 'Bank Contoh', number: '0000000000', holder: 'PT Arunika Journey Nusantara' }],
  siteUrl: 'https://contoh.example/',
  now: NOW,
  ...over,
});

describe('pdfText', () => {
  it('menyisakan WinAnsi, mengganti tanda umum, menghapus aksen di luar Latin-1', () => {
    expect(pdfText('Rp 1.000 – “oke” …')).toBe('Rp 1.000 – “oke” …');
    expect(pdfText('A → B ≥ 3')).toBe('A -> B >= 3');
    expect(pdfText('Şükrü Öztürk')).toBe('Sükrü Öztürk');
    expect(pdfText('Pantai 🌊 indah\nbaris')).toBe('Pantai  indah\nbaris');
  });

  it('huruf Latin tanpa dekomposisi dipetakan ke huruf dasar (nama Vietnam, Polandia)', () => {
    expect(pdfText('Đặng Văn Hùng')).toBe('Dang Van Hùng');
    expect(pdfText('Łukasz Włodarczyk')).toBe('Lukasz Wlodarczyk');
  });

  it('huruf yang tidak bisa dituliskan menjadi ? (hilangnya terlihat), simbol dan kontrol dibuang', () => {
    expect(pdfText('李明')).toBe('??');
    expect(pdfText('Kim 민준')).toBe('Kim ??');
    expect(pdfText('محمد علي')).toBe('???? ???');
    expect(pdfText('a\u200bb\u0000c')).toBe('abc');
  });
});

describe('PdfBuilder.wrap', () => {
  it('kata ribuan huruf tanpa spasi dipecah cepat dan setiap baris muat di kolom', async () => {
    const b = await PdfBuilder.create({ title: 't', subject: 's', footer: 'f' });
    const width = 130;
    const t0 = performance.now();
    const lines = b.wrap('W'.repeat(4_000), b.fonts.sans, 10, width);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(1_500);
    expect(lines.join('').length).toBe(4_000);
    for (const l of lines) expect(b.fonts.sans.widthOfTextAtSize(l, 10)).toBeLessThanOrEqual(width);
  });

  it('kolom lebih sempit dari satu huruf tetap selesai (satu huruf per baris)', async () => {
    const b = await PdfBuilder.create({ title: 't', subject: 's', footer: 'f' });
    const lines = b.wrap('WWWW', b.fonts.sans, 10, 2);
    expect(lines.join('')).toBe('WWWW');
  });

  it('kalimat biasa tetap dibungkus di batas kata', async () => {
    const b = await PdfBuilder.create({ title: 't', subject: 's', footer: 'f' });
    const lines = b.wrap('satu dua tiga empat lima enam', b.fonts.sans, 10, 60);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join(' ')).toBe('satu dua tiga empat lima enam');
  });
});

describe('ringkasan reservasi PDF', () => {
  it('hanya Confirmed atau Selesai', () => {
    expect(summaryAvailable('confirmed')).toBe(true);
    expect(summaryAvailable('completed')).toBe(true);
    for (const s of ['pending_payment', 'cancelled', 'needs_attention', 'expired', 'draft']) {
      expect(summaryAvailable(s)).toBe(false);
    }
    expect(summaryFilename('ARJ-2612-0042')).toBe('Ringkasan-ARJ-2612-0042.pdf');
  });

  it('memuat detail, peserta, harga, sisa, rekening, dan versi legal', async () => {
    const bytes = await bookingSummaryPdf(input());
    expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe('%PDF-');
    const doc = await PDFDocument.load(bytes);
    expect(doc.getTitle()).toBe('Ringkasan Reservasi ARJ-2612-0042');
    const t = printedText(bytes);
    for (const s of [
      'Ringkasan Reservasi',
      'ARJ-2612-0042',
      'Confirmed',
      'Bromo Sunrise -> Kawah Ijen',
      'Stasiun Malang',
      'Sükrü Öztürk',
      'Vegetarian',
      'Rp 3.500.000',
      'Rp 1.750.000',
      'Rp 2.450.000',
      'paling lambat',
      'Bank Contoh 0000000000',
      'Syarat dan Ketentuan versi 2.0',
      'https://contoh.example/legal/syarat-ketentuan?versi=2',
      'Halaman 1 dari',
    ]) {
      expect(t, s).toContain(s);
    }
  });

  it('lunas tanpa rekening; reservasi staf tanpa versi legal; Selesai', async () => {
    const t = printedText(
      await bookingSummaryPdf(
        input({
          view: view({
            status: 'completed',
            balanceStatus: 'paid',
            paidAmount: 3_500_000,
            restAmount: 0,
          }),
          legal: null,
          accounts: [],
        }),
      ),
    );
    expect(t).toContain('Selesai');
    expect(t).toContain('Lunas');
    expect(t).not.toContain('Bank Contoh 0000000000');
    expect(t).toContain('dicatat oleh tim kami');
  });

  it('peserta banyak: pindah halaman dengan judul tabel diulang', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({
      fullName: `Peserta Nomor ${i + 1}`,
      kind: 'adult' as const,
      specialNeeds: null,
    }));
    const bytes = await bookingSummaryPdf(
      input({ view: view({ participants: many, adults: 60 }) }),
    );
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBeGreaterThan(1);
    const t = printedText(bytes);
    expect(t).toContain('Peserta Nomor 60');
    expect(t.split('Nama lengkap').length - 1).toBeGreaterThan(1);
  });
});

const proposal = (over: Partial<ProposalView['proposal']> = {}): ProposalView => ({
  request: {
    code: 'RQ-2612-0007',
    status: 'proposal_sent',
    destination: 'Yogyakarta',
    startDate: '2026-12-19',
    endDate: '2026-12-21',
    participants: 6,
    durationDays: 3,
    createdAt: new Date('2026-12-01T02:00:00Z'),
  },
  proposal: {
    version: 2,
    status: 'sent',
    priceTotal: 18_000_000,
    validUntil: new Date('2026-12-10T16:59:00Z'),
    sentAt: new Date('2026-12-02T02:00:00Z'),
    approvedAt: null,
    revisionNote: null,
    ...over,
  },
  content: {
    title: 'Proposal perjalanan Yogyakarta untuk',
    titleEm: 'keluarga Anda',
    destinationNote: 'Kota dan pantai selatan',
    paceNote: 'Santai',
    itinerary: [
      {
        dayNo: 1,
        date: '2026-12-19',
        title: 'Tiba dan Malioboro',
        items: [{ time: '09.00', title: 'Jemput bandara', detail: 'Bandara YIA' }],
      },
    ],
    included: ['Transportasi AC'],
    excluded: ['Tiket pesawat'],
    stays: [
      {
        kicker: 'Malam 1-2',
        name: 'Hotel Contoh',
        description: 'Dekat Malioboro',
        facts: '3 kamar',
      },
    ],
    priceLines: [{ label: 'Paket 6 orang', amount: 18_000_000 }],
    priceBasis: 'per rombongan',
    customerNote: 'Kami sesuaikan dengan lansia.',
    settlementNote: '',
  },
  dp: { amount: 5_400_000, balance: 12_600_000 },
  sample: false,
});

describe('proposal PDF', () => {
  it('memuat ringkasan, itinerary, fasilitas, harga, dan syarat', async () => {
    const bytes = await proposalPdf(proposal(), { siteUrl: 'https://contoh.example', now: NOW });
    expect(proposalFilename('RQ-2612-0007', 2)).toBe('Proposal-RQ-2612-0007-v2.pdf');
    const t = printedText(bytes);
    for (const s of [
      'Proposal perjalanan Yogyakarta untuk keluarga Anda',
      'RQ-2612-0007',
      'STATUS: MENUNGGU PERSETUJUAN',
      'Kami sesuaikan dengan lansia.',
      'Tiba dan Malioboro',
      'Jemput bandara',
      'Transportasi AC',
      'Tiket pesawat',
      'Hotel Contoh',
      'Rp 18.000.000',
      'Rp 5.400.000',
      'Rp 12.600.000',
      'paling lambat 7 hari',
      'https://contoh.example/private-trip/proposal/RQ-2612-0007',
    ]) {
      expect(t, s).toContain(s);
    }
  });

  it('status mengikuti keadaan proposal', async () => {
    const approved = printedText(
      await proposalPdf(
        proposal({ status: 'approved', approvedAt: new Date('2026-12-03T03:00:00Z') }),
        { siteUrl: 'https://contoh.example', now: NOW },
      ),
    );
    expect(approved).toContain('STATUS: DISETUJUI');
    const expired = printedText(
      await proposalPdf(proposal({ validUntil: new Date('2026-12-01T00:00:00Z') }), {
        siteUrl: 'https://contoh.example',
        now: NOW,
      }),
    );
    expect(expired).toContain('STATUS: KEDALUWARSA');
  });
});
