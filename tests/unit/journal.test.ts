import { describe, expect, it } from 'vitest';
import {
  featuredStory,
  listStories,
  nextStory,
  PAGE_SIZE,
  relatedStories,
  type Story,
  type Topic,
} from '../../src/content/journal';
import {
  blocksOf,
  bodyImageKeys,
  bodyToText,
  parseBody,
  readMinutesOf,
  storedBody,
} from '../../src/features/journal/body';
import { parsePostForm, postView, toWibInput, wibDateTime } from '../../src/features/journal/admin';
import { JOURNAL_SAMPLES } from '../../scripts/journal-samples';

const SAMPLE = `>> Pembuka yang tenang.

## Bukit Kingkong | Kingkong
Terbaik untuk: pemula, keluarga

Paragraf pertama
berlanjut di baris kedua.

> Kutipan pendek.

![Kabut pagi](foto/bromo-lautan-kabut.webp "Lautan pasir")

![Satu](foto/a.webp)
![Dua](media/2026/12/b.jpg)

| Waktu | Kegiatan |
| --- | --- |
| 03.00 | Berangkat |
| 05.30 | Matahari terbit |`;

describe('isi cerita: teks bertanda <-> blok', () => {
  it('mengurai semua jenis blok', () => {
    const { blocks, errors } = parseBody(SAMPLE);
    expect(errors).toEqual([]);
    expect(blocks).toEqual([
      { type: 'lead', text: 'Pembuka yang tenang.' },
      { type: 'heading', text: 'Bukit Kingkong', toc: 'Kingkong', bestFor: 'pemula, keluarga' },
      { type: 'paragraph', text: 'Paragraf pertama berlanjut di baris kedua.' },
      { type: 'quote', text: 'Kutipan pendek.' },
      {
        type: 'image',
        foto: 'foto/bromo-lautan-kabut.webp',
        alt: 'Kabut pagi',
        caption: 'Lautan pasir',
      },
      {
        type: 'gallery',
        images: [
          { foto: 'foto/a.webp', alt: 'Satu' },
          { foto: 'media/2026/12/b.jpg', alt: 'Dua' },
        ],
      },
      {
        type: 'table',
        head: ['Waktu', 'Kegiatan'],
        rows: [
          ['03.00', 'Berangkat'],
          ['05.30', 'Matahari terbit'],
        ],
      },
    ]);
  });

  it('bolak-balik tanpa kehilangan isi', () => {
    const first = parseBody(SAMPLE).blocks;
    const again = parseBody(bodyToText(first));
    expect(again.errors).toEqual([]);
    expect(again.blocks).toEqual(first);
  });

  it('menolak gambar tanpa alt, alamat asing, dan tabel tak rata', () => {
    const { errors } = parseBody(
      '![](foto/a.webp)\n\n![Foto](https://contoh.test/a.webp)\n\n![Foto](foto/../rahasia.webp)\n\n| a | b |\n| c |',
    );
    expect(errors.join(' ')).toMatch(/Blok 1: gambar wajib punya teks alternatif/);
    expect(errors.join(' ')).toMatch(/Blok 2: alamat gambar/);
    expect(errors.join(' ')).toMatch(/Blok 3: alamat gambar/);
    expect(errors.join(' ')).toMatch(/Blok 4/);
  });

  it('teks HTML tetap teks biasa', () => {
    const { blocks } = parseBody('<script>alert(1)</script>');
    expect(blocks).toEqual([{ type: 'paragraph', text: '<script>alert(1)</script>' }]);
  });

  it('menghitung kunci gambar, menit baca, dan membaca isi tersimpan dengan aman', () => {
    const blocks = parseBody(SAMPLE).blocks;
    expect(bodyImageKeys(blocks)).toEqual([
      'foto/bromo-lautan-kabut.webp',
      'foto/a.webp',
      'media/2026/12/b.jpg',
    ]);
    expect(readMinutesOf([])).toBe(1);
    expect(readMinutesOf([{ type: 'paragraph', text: 'kata '.repeat(1000) }])).toBe(5);
    const stored = storedBody(blocks);
    expect(blocksOf(stored)).toEqual(blocks);
    expect(blocksOf(null)).toEqual([]);
    expect(blocksOf({ format: 'lain', blocks: 'bukan daftar' })).toEqual([]);
  });

  it('semua cerita contoh valid', () => {
    for (const s of JOURNAL_SAMPLES) {
      if (typeof s.body === 'string') expect(parseBody(s.body).errors, s.slug).toEqual([]);
    }
    expect(JOURNAL_SAMPLES.filter((s) => s.featured)).toHaveLength(1);
  });
});

const topic = (slug: string, position: number, showInFilter = true): Topic => ({
  slug,
  name: slug.toUpperCase(),
  position,
  showInFilter,
});
const TOPICS = [topic('alam', 2), topic('budaya', 1), topic('tamu', 3, false)];
const story = (slug: string, date: string, over: Partial<Story> = {}): Story => ({
  slug,
  title: slug,
  excerpt: '',
  cover: { foto: 'foto/a.webp', alt: '' },
  topics: [],
  destinasi: null,
  publishedAt: date,
  readMinutes: 1,
  author: null,
  sample: false,
  body: [],
  ...over,
});

describe('daftar Jurnal', () => {
  const bromo = { slug: 'bromo', name: 'Bromo' };
  const dieng = { slug: 'dieng', name: 'Dieng' };
  const stories = [
    story('a', '2026-11-01', { topics: [TOPICS[0]!], destinasi: bromo }),
    story('b', '2026-11-03', { topics: [TOPICS[1]!], destinasi: dieng }),
    story('c', '2026-11-02', { topics: [TOPICS[0]!, TOPICS[1]!], destinasi: bromo }),
    story('pilihan', '2026-10-01', { featured: true }),
  ];

  it('mengurutkan terbaru, memisahkan cerita pilihan, dan menyaring', () => {
    const all = listStories(stories, TOPICS);
    expect(all.items.map((s) => s.slug)).toEqual(['b', 'c', 'a']);
    expect(all.topics.map((t) => t.slug)).toEqual(['budaya', 'alam']);
    expect(all.destinations.map((d) => d.slug)).toEqual(['bromo', 'dieng']);
    expect(all.destinasiCounts).toEqual({ semua: 3, bromo: 2, dieng: 1 });

    const alam = listStories(stories, TOPICS, { topik: 'alam' });
    expect(alam.items.map((s) => s.slug)).toEqual(['c', 'a']);
    expect(alam.destinasiCounts).toEqual({ semua: 2, bromo: 2, dieng: 0 });
    expect(listStories(stories, TOPICS, { topik: 'alam', destinasi: 'dieng' }).total).toBe(0);
    // Topik tersembunyi dan slug asing diabaikan.
    expect(listStories(stories, TOPICS, { topik: 'tamu' }).total).toBe(3);
    expect(listStories(stories, TOPICS, { destinasi: 'mars' }).total).toBe(3);
    expect(featuredStory(stories)?.slug).toBe('pilihan');
  });

  it('memecah halaman dan menjepit nomor halaman', () => {
    const many = Array.from({ length: PAGE_SIZE + 2 }, (_, i) =>
      story(`s${i}`, `2026-10-${String(i + 1).padStart(2, '0')}`),
    );
    expect(listStories(many, TOPICS, { halaman: 2 }).items).toHaveLength(2);
    expect(listStories(many, TOPICS, { halaman: 99 }).page).toBe(2);
    expect(listStories([], TOPICS).totalPages).toBe(1);
  });

  it('Berikutnya berputar dan Baca juga mengutamakan topik yang sama', () => {
    const b = stories[1]!;
    expect(nextStory(stories, b)?.slug).toBe('c');
    expect(nextStory(stories, stories[3]!)?.slug).toBe('b');
    expect(nextStory([b], b)).toBeUndefined();
    expect(relatedStories(stories, stories[0]!, 2).map((s) => s.slug)).toEqual(['c', 'b']);
  });
});

function form(fields: Record<string, string | string[]>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) f.append(k, x);
  return f;
}

describe('form cerita', () => {
  it('membuat slug dari judul dan merapikan topik', () => {
    const input = parsePostForm(
      form({
        judul: 'Fajar di Bromo, Tanpa Keramaian!',
        miring: 'Bromo',
        topik: 'alam',
        topik_lain: ['alam', 'budaya'],
        isi: 'Halo.',
        pilihan: 'ya',
      }),
    );
    expect(input.slug).toBe('fajar-di-bromo-tanpa-keramaian');
    expect(input.extraTopics).toEqual(['budaya']);
    expect(input.featured).toBe(true);
    expect(input.coverMediaId).toBeNull();
  });

  it('mengumpulkan galat per kolom', () => {
    try {
      parsePostForm(
        form({
          judul: 'ab',
          miring: 'tidak ada',
          slug: 'Slug Salah',
          topik_lain: ['a', 'b', 'c'],
          trip: ['bukan-uuid'],
          jadwal: '2026-02-30T10:00',
          isi: '![](foto/a.webp)',
        }),
      );
      throw new Error('seharusnya gagal');
    } catch (e) {
      const issues = (e as { issues: Record<string, string> }).issues;
      expect(Object.keys(issues).sort()).toEqual(
        ['isi', 'jadwal', 'judul', 'miring', 'slug', 'topik', 'topik_lain'].sort(),
      );
    }
  });

  it('tanggal-jam WIB', () => {
    expect(wibDateTime('2026-12-10T08:30')?.toISOString()).toBe('2026-12-10T01:30:00.000Z');
    expect(wibDateTime('2026-12-10T00:15')?.toISOString()).toBe('2026-12-09T17:15:00.000Z');
    expect(wibDateTime('2026-02-30T08:00')).toBeNull();
    expect(wibDateTime('2026-12-10T24:00')).toBeNull();
    expect(toWibInput(new Date('2026-12-09T17:15:00Z'))).toBe('2026-12-10T00:15');
    expect(toWibInput(null)).toBe('');
  });

  it('status tampilan: terjadwal yang sudah lewat dianggap terbit', () => {
    const now = new Date('2026-12-04T00:00:00Z');
    expect(postView('scheduled', new Date('2026-12-03T00:00:00Z'), now)).toBe('terbit');
    expect(postView('scheduled', new Date('2026-12-05T00:00:00Z'), now)).toBe('terjadwal');
    expect(postView('published', null, now)).toBe('terbit');
    expect(postView('archived', null, now)).toBe('arsip');
    expect(postView('draft', null, now)).toBe('draf');
  });
});
