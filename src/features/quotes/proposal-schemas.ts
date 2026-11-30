import { z } from 'zod';
import { formatRupiah } from '../../lib/format';
import { isRealDate, jakartaToday } from './schemas';

/**
 * Validasi proposal Private Trip (server = sumber kebenaran). Dua tingkat:
 *  - DRAF (`validateDraft`): longgar, supaya admin bisa menyimpan pekerjaan setengah jadi. Yang ditolak hanya
 *    bentuk yang salah (angka bukan angka, teks terlalu panjang, tanggal yang tidak ada).
 *  - KIRIM (`sendIssues`): ketat, karena inilah yang dilihat pelanggan. Itinerary, fasilitas, harga final, dan
 *    masa berlaku wajib lengkap; rincian harga (bila ada) harus berjumlah SAMA dengan harga final.
 * Harga final selalu diisi admin dan tidak pernah dihitung otomatis (PRD); rincian hanya penjelasan untuk
 * pelanggan. Margin dan biaya internal sengaja tidak disimpan di sini.
 * Kunci galat berupa jalur bidang ("itinerary.0.items.1.time", "priceTotal") yang dibaca form dashboard.
 */

export const PRICE_BASES = ['per rombongan', 'per orang'] as const;

export const LIMITS = {
  days: 14,
  items: 12,
  lines: 12,
  facilities: 15,
  stays: 4,
  maxTotal: 2_000_000_000,
  maxValidDays: 90,
  defaultValidDays: 14,
} as const;

const TIME = /^([01]?\d|2[0-3])[.:]([0-5]\d)$/;
export const isValidTime = (v: string) => TIME.test(v);

/** "8:30" dan "08.30" menjadi "08.30" (format tampilan proposal). Nilai yang bukan jam dikembalikan apa adanya. */
export function normalizeTime(value: string): string {
  const v = value.trim();
  const m = TIME.exec(v);
  return m ? `${m[1]!.padStart(2, '0')}.${m[2]}` : v;
}

const text = (max: number) => z.string().trim().max(max, `Maksimal ${max} karakter.`);

const itemShape = z.object({
  time: text(8).transform(normalizeTime),
  title: text(120).default(''),
  detail: text(300).default(''),
});
const dayShape = z.object({
  title: text(120).default(''),
  items: z
    .array(itemShape)
    .max(LIMITS.items, `Maksimal ${LIMITS.items} kegiatan per hari.`)
    .default([]),
});
const stayShape = z.object({
  kicker: text(120).default(''),
  name: text(120).default(''),
  description: text(300).default(''),
  facts: text(200).default(''),
});
const lineShape = z.object({
  label: text(80).default(''),
  amount: z
    .number({ error: 'Jumlah harus berupa angka.' })
    .int('Jumlah harus bilangan bulat.')
    .min(0, 'Jumlah tidak boleh negatif.')
    .max(LIMITS.maxTotal, 'Jumlah terlalu besar.'),
});

export const proposalShape = z.object({
  title: text(120).default(''),
  titleEm: text(60).default(''),
  destinationNote: text(200).default(''),
  paceNote: text(200).default(''),
  itinerary: z.array(dayShape).max(LIMITS.days, `Maksimal ${LIMITS.days} hari.`).default([]),
  included: z
    .array(text(200))
    .max(LIMITS.facilities, `Maksimal ${LIMITS.facilities} baris.`)
    .default([]),
  excluded: z
    .array(text(200))
    .max(LIMITS.facilities, `Maksimal ${LIMITS.facilities} baris.`)
    .default([]),
  stays: z.array(stayShape).max(LIMITS.stays, `Maksimal ${LIMITS.stays} penginapan.`).default([]),
  priceLines: z
    .array(lineShape)
    .max(LIMITS.lines, `Maksimal ${LIMITS.lines} baris rincian.`)
    .default([]),
  priceBasis: z
    .enum(['', ...PRICE_BASES], { error: 'Pilihan basis hitung tidak dikenal.' })
    .default(''),
  priceTotal: z
    .number({ error: 'Harga final harus berupa angka.' })
    .int('Harga final harus bilangan bulat.')
    .min(0, 'Harga final tidak boleh negatif.')
    .max(LIMITS.maxTotal, 'Harga final terlalu besar.')
    .default(0),
  /** yyyy-mm-dd (hari terakhir proposal berlaku, WIB); kosong di draf berarti memakai bawaan. */
  validUntil: z.string().trim().max(10).default(''),
  customerNote: text(1500).default(''),
  settlementNote: text(200).default(''),
});
export type ProposalInput = z.infer<typeof proposalShape>;
export type ProposalIssues = Record<string, string>;

export function shapeIssues(error: z.ZodError): ProposalIssues {
  const out: ProposalIssues = {};
  for (const issue of error.issues) {
    const key = issue.path.join('.') || 'form';
    if (!(key in out)) out[key] = issue.message;
  }
  return out;
}

/** Tambah hari ke tanggal ISO tanpa zona (UTC murni, aman dari DST). */
export function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Hari terakhir masa berlaku berakhir pada 23.59.59 WIB. */
export const validUntilDate = (iso: string) => new Date(`${iso}T23:59:59+07:00`);

/** Bentuk tervalidasi untuk SIMPAN DRAF. Mengembalikan galat bentuk saja. */
export function validateDraft(
  raw: unknown,
): { ok: true; value: ProposalInput } | { ok: false; issues: ProposalIssues } {
  const parsed = proposalShape.safeParse(raw ?? {});
  if (!parsed.success) return { ok: false, issues: shapeIssues(parsed.error) };
  const issues: ProposalIssues = {};
  if (parsed.data.validUntil && !isRealDate(parsed.data.validUntil)) {
    issues.validUntil = 'Tanggal belum valid.';
  }
  return Object.keys(issues).length > 0 ? { ok: false, issues } : { ok: true, value: parsed.data };
}

/** Galat KIRIM: kosong berarti proposal layak dilihat pelanggan. */
export function sendIssues(v: ProposalInput, now: Date = new Date()): ProposalIssues {
  const issues: ProposalIssues = {};
  if (!v.title) issues.title = 'Judul proposal wajib diisi.';

  if (v.itinerary.length === 0) issues.itinerary = 'Isi minimal satu hari itinerary.';
  v.itinerary.forEach((day, i) => {
    if (!day.title) issues[`itinerary.${i}.title`] = 'Judul hari wajib diisi.';
    if (day.items.length === 0) {
      issues[`itinerary.${i}.items`] = 'Setiap hari butuh minimal satu kegiatan.';
    }
    day.items.forEach((item, j) => {
      if (!isValidTime(item.time)) {
        issues[`itinerary.${i}.items.${j}.time`] = 'Jam tidak valid. Contoh: 08.30.';
      }
      if (!item.title) issues[`itinerary.${i}.items.${j}.title`] = 'Judul kegiatan wajib diisi.';
    });
  });

  if (v.included.length === 0) issues.included = 'Isi minimal satu fasilitas yang termasuk.';

  if (v.priceTotal < 1) issues.priceTotal = 'Harga final wajib diisi (lebih dari nol).';
  if (v.priceLines.length > 0) {
    v.priceLines.forEach((line, i) => {
      if (!line.label) issues[`priceLines.${i}.label`] = 'Keterangan wajib diisi.';
    });
    const sum = v.priceLines.reduce((n, l) => n + l.amount, 0);
    if (sum !== v.priceTotal) {
      issues.priceLines = `Jumlah rincian (${formatRupiah(sum)}) harus sama dengan harga final (${formatRupiah(v.priceTotal)}).`;
    }
  }

  const today = jakartaToday(now);
  if (!v.validUntil) issues.validUntil = 'Pilih tanggal masa berlaku proposal.';
  else if (!isRealDate(v.validUntil)) issues.validUntil = 'Tanggal belum valid.';
  else if (v.validUntil <= today) issues.validUntil = 'Masa berlaku harus setelah hari ini.';
  else if (v.validUntil > addDaysIso(today, LIMITS.maxValidDays)) {
    issues.validUntil = `Masa berlaku paling lama ${LIMITS.maxValidDays} hari dari hari ini.`;
  }
  return issues;
}
