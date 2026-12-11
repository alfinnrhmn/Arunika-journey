/**
 * Bentuk data dan aturan tampilan Jurnal (/journal dan /journal/<slug>).
 *
 * Cerita datang dari database (tabel `posts`, `topics`, `post_topics`, `post_trips`, `destinations`, `media`) lewat
 * src/features/journal/public.ts, yang memetakannya ke bentuk `Story` di bawah. Modul ini murni: penyaringan,
 * pengurutan, halaman, "Berikutnya", dan "Baca juga" dikerjakan di server atas daftar cerita yang sudah terbit.
 * Cerita contoh (fiktif) untuk pengembangan ada di scripts/journal-samples.ts dan ditanam oleh seed.
 */

export interface Topic {
  slug: string;
  name: string;
  position: number;
  showInFilter: boolean;
}

export interface Destinasi {
  slug: string;
  name: string;
}

/** Blok isi artikel. `lead` (paragraf pembuka miring), `gallery`, dan `table` dipakai rancangan di luar daftar dasar. */
export type Block =
  | { type: 'lead'; text: string }
  | {
      type: 'heading';
      text: string;
      /** Label pendek untuk "Di cerita ini". */ toc?: string;
      bestFor?: string;
    }
  | { type: 'paragraph'; text: string }
  | { type: 'quote'; text: string }
  | { type: 'list'; items: string[] }
  /** `foto` = kunci penyimpanan (`foto/...` atau `media/...`). */
  | { type: 'image'; foto: string; alt: string; caption?: string }
  | { type: 'gallery'; images: { foto: string; alt: string }[] }
  | { type: 'table'; head: string[]; rows: string[][] };

export interface Story {
  slug: string;
  title: string;
  /** Kata di dalam judul yang dimiringkan (gaya rancangan), bila ada. */
  titleEm?: string;
  excerpt: string;
  /** `foto` = kunci penyimpanan; ukuran asli bila diketahui (dari Pustaka Media). */
  cover: { foto: string; alt: string; caption?: string; width?: number; height?: number };
  /** Topik berurutan; yang pertama adalah topik utama. */
  topics: Topic[];
  /** Destinasi cerita, atau null untuk cerita umum. */
  destinasi: Destinasi | null;
  /** YYYY-MM-DD (WIB); null = belum terbit (hanya di pratinjau). */
  publishedAt: string | null;
  readMinutes: number;
  /** Nama penulis; null = "Tim Arunika Journey". */
  author: string | null;
  /** Catatan di bawah artikel, mis. siapa yang memeriksa. */
  note?: string;
  /** Cerita pilihan: tampil di hero daftar, bukan di kisi. */
  featured?: boolean;
  /** Tanda cerita contoh (label "Contoh"). Cerita dari database tidak memakainya. */
  sample: boolean;
  /** Slug trip yang terkait dengan cerita ini (berurutan). */
  tripSlugs?: string[];
  /** Judul dan deskripsi untuk mesin pencari; kosong = judul dan ringkasan. */
  seo?: { title?: string; description?: string };
  /** Ajakan penutup khusus; bila kosong dipakai `DEFAULT_CTA`. */
  cta?: { title: string; em: string; body: string };
  /** Isi; kosong pada daftar (hanya detail yang memuat isi). */
  body: Block[];
}

/** Ajakan penutup bawaan (daftar dan cerita tanpa ajakan sendiri). `{em}` diganti kata miring; \n jeda baris desktop. */
export const DEFAULT_CTA = {
  title: 'Siap menulis \ncerita {em} sendiri?',
  em: 'Anda',
  body: 'Pilih tanggal di Open Trip yang sudah terjadwal, atau ceritakan perjalanan impian Anda dan tim kami menyusun proposalnya.',
};

/** Jumlah cerita per halaman daftar (rancangan desktop: 8). */
export const PAGE_SIZE = 8;

/** Terbaru lebih dulu; tanggal sama mengikuti urutan masukan. */
export function sortStories(list: Story[]): Story[] {
  return list
    .map((s, i) => ({ s, i }))
    .sort((a, b) => {
      const da = a.s.publishedAt ?? '';
      const db = b.s.publishedAt ?? '';
      if (da !== db) return da < db ? 1 : -1;
      return a.i - b.i;
    })
    .map((x) => x.s);
}

export interface ListQuery {
  topik?: string | null;
  destinasi?: string | null;
  halaman?: number;
}

export interface ListResult {
  items: Story[];
  /** Jumlah hasil setelah disaring (seluruh halaman). */
  total: number;
  page: number;
  totalPages: number;
  /** Topik untuk chip filter (urut posisi). */
  topics: Topic[];
  /** Destinasi yang punya cerita, untuk daftar filter. */
  destinations: Destinasi[];
  /** Jumlah cerita per destinasi, menghormati penyaring topik; kunci 'semua' = seluruhnya. */
  destinasiCounts: Record<string, number>;
  topic?: Topic;
  destinasi?: Destinasi;
}

/**
 * Kisi daftar: semua cerita selain cerita pilihan (yang tampil di hero), disaring dan dipecah per halaman. Slug topik
 * atau destinasi yang tidak dikenal diabaikan.
 */
export function listStories(stories: Story[], topics: Topic[], q: ListQuery = {}): ListResult {
  const filterTopics = topics.filter((t) => t.showInFilter).sort((a, b) => a.position - b.position);
  const destinations = [
    ...new Map(
      stories.filter((s) => s.destinasi).map((s) => [s.destinasi!.slug, s.destinasi!]),
    ).values(),
  ].sort((a, b) => a.name.localeCompare(b.name, 'id'));
  const topic = q.topik ? filterTopics.find((t) => t.slug === q.topik) : undefined;
  const dest = q.destinasi ? destinations.find((d) => d.slug === q.destinasi) : undefined;

  const base = sortStories(stories).filter((s) => !s.featured);
  const byTopic = topic ? base.filter((s) => s.topics.some((t) => t.slug === topic.slug)) : base;
  const destinasiCounts: Record<string, number> = { semua: byTopic.length };
  for (const d of destinations)
    destinasiCounts[d.slug] = byTopic.filter((s) => s.destinasi?.slug === d.slug).length;
  const filtered = dest ? byTopic.filter((s) => s.destinasi?.slug === dest.slug) : byTopic;
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const page = Math.min(Math.max(1, Math.trunc(q.halaman ?? 1) || 1), totalPages);
  return {
    items: filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    total: filtered.length,
    page,
    totalPages,
    topics: filterTopics,
    destinations,
    destinasiCounts,
    topic,
    destinasi: dest,
  };
}

/** Cerita pilihan terbaru (hero daftar). */
export const featuredStory = (stories: Story[]): Story | undefined =>
  sortStories(stories).find((s) => s.featured);

/** Cerita "Berikutnya": cerita sesudahnya dalam urutan terbaru (berputar). */
export function nextStory(stories: Story[], s: Story): Story | undefined {
  const all = sortStories(stories);
  if (all.length < 2) return undefined;
  const i = all.findIndex((x) => x.slug === s.slug);
  return all[(i + 1) % all.length];
}

/** "Baca juga": cerita yang topiknya paling banyak sama, maksimal `n`. */
export function relatedStories(stories: Story[], s: Story, n = 3): Story[] {
  const mine = new Set(s.topics.map((t) => t.slug));
  return sortStories(stories)
    .filter((x) => x.slug !== s.slug)
    .map((x) => ({ x, score: x.topics.filter((t) => mine.has(t.slug)).length }))
    .sort((a, b) => b.score - a.score)
    .map((r) => r.x)
    .slice(0, n);
}

/** Label kartu: dua topik pertama, mis. "Destinasi · Alam". */
export const cardLabel = (s: Story) =>
  s.topics
    .slice(0, 2)
    .map((t) => t.name)
    .join(' · ');

/** Label di atas judul detail: dua topik pertama + destinasi (bila ada), mis. "Destinasi · Alam · Bromo". */
export function eyebrowLabel(s: Story): string {
  return [
    ...s.topics.slice(0, 2).map((t) => t.name),
    ...(s.destinasi ? [s.destinasi.name] : []),
  ].join(' · ');
}

const BULAN = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
];

/** "2026-11-20" -> "20 November 2026"; null -> "Belum terbit". */
export function dateLabel(iso: string | null): string {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso) : null;
  if (!m) return 'Belum terbit';
  return `${Number(m[3])} ${BULAN[Number(m[2]) - 1]} ${m[1]}`;
}

/** Judul dipecah di sekitar kata miring: [sebelum, miring, sesudah]. */
export function titleParts(s: Story): [string, string, string] {
  const em = s.titleEm;
  const at = em ? s.title.indexOf(em) : -1;
  if (!em || at < 0) return [s.title, '', ''];
  return [s.title.slice(0, at), em, s.title.slice(at + em.length)];
}

export const authorLabel = (s: Story) => s.author ?? 'Tim Arunika Journey';
export const readLabel = (s: Story) => `${s.readMinutes} mnt baca`;

/** Subjudul artikel berurutan (untuk "Di cerita ini"); id mengikuti urutan: s1, s2, ... */
export function outline(s: Story): { id: string; text: string; n: string }[] {
  return s.body
    .filter((b): b is Extract<Block, { type: 'heading' }> => b.type === 'heading')
    .map((b, i) => ({ id: `s${i + 1}`, text: b.toc ?? b.text, n: String(i + 1).padStart(2, '0') }));
}

/**
 * Pola rasio gambar kartu kisi menurut urutan: desktop (dua kolom berselang-seling) dan tablet/mobile.
 * Mengikuti rancangan; urutan diulang bila cerita lebih dari delapan.
 */
export const RATIO_DESKTOP = [
  'portrait',
  'tall',
  'tall',
  'portrait',
  'portrait',
  'tall',
  'tall',
  'portrait',
] as const;
export const RATIO_SMALL = [
  'portrait',
  'tall',
  'square',
  'portrait',
  'square',
  'tall',
  'portrait',
  'square',
] as const;
