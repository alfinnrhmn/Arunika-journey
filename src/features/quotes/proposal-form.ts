/**
 * Pembaca form penyusun proposal (dashboard). Fungsi murni: mengubah isian bertingkat
 * (hari[0][kegiatan][1][jam], harga[2][jumlah], ...) menjadi bentuk yang divalidasi `proposal-schemas.ts`.
 * Baris yang seluruh kolomnya kosong dibuang; yang sebagian terisi dibawa apa adanya agar validasi memberi
 * galat di barisnya. Tidak ada keputusan bisnis di sini: semua aturan ada di proposal-schemas.ts.
 * Form selalu menampilkan beberapa baris kosong ekstra, jadi menambah hari atau kegiatan tidak butuh JavaScript.
 */

/** Batas indeks baris yang dibaca, melindungi dari form buatan tangan dengan indeks raksasa. */
const MAX_INDEX = 99;

type Entries = Iterable<[string, FormDataEntryValue | string]>;

/**
 * "Rp 4.500.000", "4.500.000", dan "4500000" menjadi 4500000. Kosong menjadi null. Selain itu (huruf, koma,
 * desimal, titik di tempat yang salah, tanda minus) menjadi NaN, yang ditolak validasi sebagai "bukan angka".
 */
export function parseRupiah(value: string): number | null {
  const t = value.replace(/rp/gi, '').replace(/\s+/g, '');
  if (t === '') return null;
  if (!/^(\d+|\d{1,3}(\.\d{3})+)$/.test(t)) return Number.NaN;
  const n = Number(t.replace(/\./g, ''));
  return Number.isSafeInteger(n) ? n : Number.NaN;
}

const lines = (value: string) =>
  value
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

export function parseProposalForm(form: { entries(): Entries }): Record<string, unknown> {
  const single = new Map<string, string>();
  const days = new Map<number, { title: string; items: Map<number, Record<string, string>> }>();
  const prices = new Map<number, Record<string, string>>();
  const stays = new Map<number, Record<string, string>>();

  const day = (i: number) => {
    let d = days.get(i);
    if (!d) days.set(i, (d = { title: '', items: new Map() }));
    return d;
  };
  const row = (map: Map<number, Record<string, string>>, i: number) => {
    let r = map.get(i);
    if (!r) map.set(i, (r = {}));
    return r;
  };

  for (const [key, raw] of form.entries()) {
    const value = typeof raw === 'string' ? raw : '';
    let m: RegExpExecArray | null;
    if ((m = /^hari\[(\d+)\]\[judul\]$/.exec(key))) {
      if (Number(m[1]) <= MAX_INDEX) day(Number(m[1])).title = value.trim();
    } else if ((m = /^hari\[(\d+)\]\[kegiatan\]\[(\d+)\]\[(jam|judul|detail)\]$/.exec(key))) {
      if (Number(m[1]) <= MAX_INDEX && Number(m[2]) <= MAX_INDEX) {
        row(day(Number(m[1])).items, Number(m[2]))[m[3]!] = value.trim();
      }
    } else if ((m = /^harga\[(\d+)\]\[(label|jumlah)\]$/.exec(key))) {
      if (Number(m[1]) <= MAX_INDEX) row(prices, Number(m[1]))[m[2]!] = value.trim();
    } else if ((m = /^inap\[(\d+)\]\[(kicker|nama|deskripsi|fakta)\]$/.exec(key))) {
      if (Number(m[1]) <= MAX_INDEX) row(stays, Number(m[1]))[m[2]!] = value.trim();
    } else {
      single.set(key, value);
    }
  }
  const get = (k: string) => single.get(k) ?? '';
  const ordered = <T>(map: Map<number, T>) =>
    [...map.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  const blank = (r: Record<string, string>) => Object.values(r).every((v) => v === '');

  const itinerary = ordered(days)
    .map((d) => ({
      title: d.title,
      items: ordered(d.items)
        .filter((r) => !blank(r))
        .map((r) => ({ time: r.jam ?? '', title: r.judul ?? '', detail: r.detail ?? '' })),
    }))
    .filter((d) => d.title !== '' || d.items.length > 0);

  const priceLines = ordered(prices)
    .filter((r) => !blank(r))
    .map((r) => ({ label: r.label ?? '', amount: parseRupiah(r.jumlah ?? '') ?? Number.NaN }));

  return {
    title: get('judul'),
    titleEm: get('judul_miring'),
    destinationNote: get('catatan_tujuan'),
    paceNote: get('catatan_ritme'),
    itinerary,
    included: lines(get('termasuk')),
    excluded: lines(get('tidak_termasuk')),
    stays: ordered(stays)
      .filter((r) => !blank(r))
      .map((r) => ({
        kicker: r.kicker ?? '',
        name: r.nama ?? '',
        description: r.deskripsi ?? '',
        facts: r.fakta ?? '',
      })),
    priceLines,
    priceBasis: get('dasar'),
    priceTotal: parseRupiah(get('total')) ?? 0,
    validUntil: get('berlaku'),
    customerNote: get('catatan'),
    settlementNote: get('pelunasan'),
  };
}

// ------------------------------------------------------------------------------------------------
// Nilai untuk ditampilkan kembali di form
// ------------------------------------------------------------------------------------------------

export interface ProposalFormValues {
  title: string;
  titleEm: string;
  destinationNote: string;
  paceNote: string;
  itinerary: { title: string; items: { time: string; title: string; detail: string }[] }[];
  /** Satu fasilitas per baris. */
  included: string;
  excluded: string;
  stays: { kicker: string; name: string; description: string; facts: string }[];
  priceLines: { label: string; amount: string }[];
  priceBasis: string;
  priceTotal: string;
  validUntil: string;
  customerNote: string;
  settlementNote: string;
}

const asText = (v: unknown) => (typeof v === 'string' ? v : '');
const asList = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v)
    ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    : [];
/** 4500000 menjadi "4.500.000"; bukan angka (NaN, kosong) menjadi "". */
const money = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) ? v.toLocaleString('id-ID') : '';

/**
 * Mengubah input proposal (dari database) atau hasil `parseProposalForm` (isian yang baru dikirim dan gagal
 * validasi) menjadi nilai siap tampil di form, tanpa melempar untuk bentuk yang aneh. Angka yang bukan angka
 * tampil kosong; galatnya ditampilkan oleh validasi di kolomnya.
 */
export function toFormValues(source: unknown): ProposalFormValues {
  const s = (source && typeof source === 'object' ? source : {}) as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? v.map(asText).join('\n') : '');
  return {
    title: asText(s.title),
    titleEm: asText(s.titleEm),
    destinationNote: asText(s.destinationNote),
    paceNote: asText(s.paceNote),
    itinerary: asList(s.itinerary).map((d) => ({
      title: asText(d.title),
      items: asList(d.items).map((i) => ({
        time: asText(i.time),
        title: asText(i.title),
        detail: asText(i.detail),
      })),
    })),
    included: list(s.included),
    excluded: list(s.excluded),
    stays: asList(s.stays).map((x) => ({
      kicker: asText(x.kicker),
      name: asText(x.name),
      description: asText(x.description),
      facts: asText(x.facts),
    })),
    priceLines: asList(s.priceLines).map((l) => ({
      label: asText(l.label),
      amount: money(l.amount),
    })),
    priceBasis: asText(s.priceBasis),
    priceTotal: money(s.priceTotal),
    validUntil: asText(s.validUntil),
    customerNote: asText(s.customerNote),
    settlementNote: asText(s.settlementNote),
  };
}

const ISSUE_LABELS: Record<string, string> = {
  title: 'Judul proposal',
  itinerary: 'Itinerary',
  included: 'Fasilitas yang termasuk',
  priceTotal: 'Harga final',
  priceLines: 'Rincian harga',
  validUntil: 'Masa berlaku',
  priceBasis: 'Basis hitung',
  customerNote: 'Catatan untuk pelanggan',
  settlementNote: 'Catatan pelunasan',
};

/** "itinerary.1.items.0.time" + pesan menjadi kalimat yang menunjuk bagian proposal: "Hari 2, kegiatan 1: ...". */
export function describeIssue(path: string, message: string): string {
  const day = /^itinerary\.(\d+)(?:\.items\.(\d+))?(?:\.(title|time|items))?$/.exec(path);
  if (day) {
    const d = `Hari ${Number(day[1]) + 1}`;
    return day[2] !== undefined
      ? `${d}, kegiatan ${Number(day[2]) + 1}: ${message}`
      : `${d}: ${message}`;
  }
  const line = /^priceLines\.(\d+)\./.exec(path);
  if (line) return `Rincian harga baris ${Number(line[1]) + 1}: ${message}`;
  const label = ISSUE_LABELS[path];
  return label ? `${label}: ${message}` : message;
}
