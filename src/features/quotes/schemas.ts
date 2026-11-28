import { z } from 'zod';
import {
  budgets,
  durations,
  errors as msg,
  partyLimits,
  sources,
  storyMax,
} from '../../content/private-request';

/**
 * Validasi server untuk form Request a Quote. SUMBER KEBENARAN: aturan di komponen klien
 * (components/private-trip/request/validate.ts) hanya umpan balik layar; server memvalidasi ulang semuanya
 * dan tidak mempercayai satu nilai pun dari klien. Pesan memakai teks yang sama dengan form agar konsisten.
 */

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Tanggal ISO (yyyy-mm-dd) yang benar-benar ada di kalender. */
export function isRealDate(v: string): boolean {
  const m = ISO.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Hari ini (yyyy-mm-dd) menurut Asia/Jakarta, bukan UTC. */
export function jakartaToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Tanggal berangkat paling jauh yang diterima: 3 tahun dari hari ini (menolak salah ketik seperti 2206). */
const MAX_YEARS_AHEAD = 3;
function addYears(iso: string, years: number): string {
  const [y, m, d] = iso.split('-');
  return `${Number(y) + years}-${m}-${d}`;
}

/**
 * Telepon nasional (kode negara +62 sudah dipilih di form): 8 sampai 13 angka. Awalan 0 atau 62 yang terlanjur
 * diketik dibuang. Disimpan sebagai `0` + nomor (format yang sama dengan nomor pemesan booking); kosong = ''.
 */
export function normalizeNationalPhone(input: string): string {
  let digits = input.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('62')) digits = digits.slice(2);
  digits = digits.replace(/^0+/, '');
  return digits.length >= 8 && digits.length <= 13 ? `0${digits}` : 'invalid';
}

const optionValues = (list: { value: string }[]) => list.map((o) => o.value);

export function requestSchema(now: Date = new Date()) {
  const today = jakartaToday(now);
  const latest = addYears(today, MAX_YEARS_AHEAD);
  const durasi = optionValues(durations) as [string, ...string[]];
  const anggaran = ['', ...optionValues(budgets)] as [string, ...string[]];
  const sumber = ['', ...optionValues(sources)] as [string, ...string[]];

  return z
    .object({
      tujuan: z
        .array(z.string().trim().min(1).max(80, 'Nama tujuan terlalu panjang.'))
        .max(8, 'Pilih paling banyak 8 tujuan.')
        .default([]),
      tanggal: z
        .string({ error: msg.tanggal })
        .trim()
        .min(1, msg.tanggal)
        .refine(isRealDate, msg.tanggalFormat)
        .refine((v) => v >= today, msg.tanggalLampau)
        .refine((v) => v <= latest, msg.tanggalFormat),
      fleksibel: z.boolean().default(false),
      durasi: z.enum(durasi, { error: msg.durasi }),
      dewasa: z
        .number({ error: msg.peserta })
        .int(msg.peserta)
        .min(partyLimits.adultMin, msg.dewasa)
        .max(partyLimits.adultMax, msg.peserta),
      anak: z
        .number({ error: msg.peserta })
        .int(msg.peserta)
        .min(partyLimits.childMin, msg.peserta)
        .max(partyLimits.childMax, msg.peserta),
      anggaran: z.enum(anggaran, { error: 'Pilihan anggaran tidak dikenal.' }).default(''),
      cerita: z.string().trim().max(storyMax, msg.cerita).default(''),
      nama: z.string({ error: msg.nama }).trim().min(1, msg.nama).min(2, msg.namaPendek).max(100),
      email: z
        .string({ error: msg.email })
        .trim()
        .toLowerCase()
        .min(1, msg.email)
        .max(160, msg.emailFormat)
        .pipe(z.email(msg.emailFormat)),
      email2: z.string({ error: msg.email2 }).trim().toLowerCase().min(1, msg.email2),
      telepon: z
        .string()
        .default('')
        .transform(normalizeNationalPhone)
        .refine((v) => v !== 'invalid', msg.telepon),
      sumber: z.enum(sumber, { error: 'Pilihan sumber tidak dikenal.' }).default(''),
    })
    .refine((v) => v.email === v.email2, { message: msg.email2Beda, path: ['email2'] });
}

export type RequestInput = z.infer<ReturnType<typeof requestSchema>>;

/**
 * Peta bidang ke pesan untuk form. `dewasa` dan `anak` digabung ke `peserta` (satu kolom di form); bila hanya
 * satu kolom yang salah, pesannya yang dipakai.
 */
export function requestIssues(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const first = String(issue.path[0] ?? 'form');
    const key = first === 'dewasa' || first === 'anak' ? 'peserta' : first;
    if (!(key in out)) out[key] = issue.message;
  }
  return out;
}
