import type { Block } from '../../content/journal';
import { badLinks, stripRich } from './inline';

/**
 * Isi artikel Jurnal ditulis staf sebagai teks biasa dengan penanda sederhana, lalu disimpan sebagai blok
 * (`posts.body` = `{ format: 'blocks/1', blocks }`). Tidak ada HTML: setiap teks dirender sebagai teks oleh komponen,
 * jadi tidak ada yang perlu disanitasi. Blok dipisah satu baris kosong.
 *
 *   >> Paragraf pembuka (huruf miring besar)
 *   ## Subjudul                      ## Subjudul | Label pendek   (label untuk "Di cerita ini")
 *   Terbaik untuk: pemula, keluarga  (baris kedua blok subjudul, opsional)
 *   > Kutipan
 *   ![Teks alternatif](foto/nama.webp "Keterangan")   satu baris = gambar; dua baris atau lebih = dua gambar berdampingan
 *   | Kolom | Kolom |                 tabel: baris pertama judul kolom
 *   - butir                          daftar: setiap baris diawali "- "
 *   Di dalam paragraf, pembuka, kutipan, dan butir daftar: **tebal** *miring* __garis bawah__ [teks](https://alamat)
 *   (lihat inline.ts)
 *   Teks lain = paragraf (pindah baris di dalam paragraf digabung menjadi spasi)
 */

export const BODY_FORMAT = 'blocks/1';
export const MAX_BLOCKS = 200;
export const MAX_BLOCK_CHARS = 5000;
export const MAX_BODY_CHARS = 60_000;

/** Kunci foto dari Pustaka Media (`media/...`) atau foto bawaan (`foto/...`). */
export const IMAGE_KEY =
  /^(?:foto|media)\/[A-Za-z0-9][A-Za-z0-9._/-]{0,200}\.(?:webp|jpe?g|png|avif)$/;
const IMAGE_LINE = /^!\[([^\]]*)\]\(\s*(\S+?)(?:\s+"([^"]*)")?\s*\)$/;
const TABLE_SEPARATOR = /^\|?[\s:|-]+\|?$/;

export interface ParsedBody {
  blocks: Block[];
  errors: string[];
}

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());

function imageOf(line: string, n: number, errors: string[]) {
  const m = IMAGE_LINE.exec(line.trim());
  if (!m) return null;
  const [, alt = '', key = '', caption] = m;
  if (!IMAGE_KEY.test(key) || key.includes('..')) {
    errors.push(
      `Blok ${n}: alamat gambar "${key.slice(0, 80)}" tidak dikenal. Pakai kunci dari Pustaka Media, mis. foto/nama.webp.`,
    );
  }
  if (!alt.trim()) errors.push(`Blok ${n}: gambar wajib punya teks alternatif di dalam [ ].`);
  return { foto: key, alt: alt.trim(), caption: caption?.trim() || undefined };
}

/** Alamat tautan yang tidak diterima di dalam teks satu blok menjadi galat blok itu. */
function checkLinks(text: string, n: number, errors: string[]) {
  for (const href of badLinks(text)) {
    errors.push(
      `Blok ${n}: alamat tautan "${href}" tidak diterima. Pakai https://, mailto:, tel:, atau jalur situs seperti /trips.`,
    );
  }
}

/** Teks bertanda -> blok. Galat dikumpulkan per blok (tidak berhenti di galat pertama). */
export function parseBody(input: string): ParsedBody {
  const errors: string[] = [];
  const text = input.replace(/\r\n?/g, '\n').trim();
  if (text.length > MAX_BODY_CHARS) {
    return {
      blocks: [],
      errors: [
        `Isi terlalu panjang (maksimal ${MAX_BODY_CHARS.toLocaleString('id-ID')} karakter).`,
      ],
    };
  }
  if (!text) return { blocks: [], errors };
  const chunks = text
    .split(/\n[ \t]*\n+/)
    .map((c) => c.trim())
    .filter(Boolean);
  if (chunks.length > MAX_BLOCKS) {
    return { blocks: [], errors: [`Terlalu banyak blok (maksimal ${MAX_BLOCKS}).`] };
  }

  const blocks: Block[] = [];
  chunks.forEach((chunk, i) => {
    const n = i + 1;
    if (chunk.length > MAX_BLOCK_CHARS) {
      errors.push(`Blok ${n}: terlalu panjang (maksimal ${MAX_BLOCK_CHARS} karakter per blok).`);
      return;
    }
    const lines = chunk.split('\n').map((l) => l.trim());

    if (lines.every((l) => l.startsWith('!['))) {
      const images = lines.map((l) => imageOf(l, n, errors));
      if (images.some((im) => !im)) {
        errors.push(
          `Blok ${n}: penulisan gambar belum benar. Contoh: ![Teks alternatif](foto/nama.webp "Keterangan").`,
        );
        return;
      }
      const ok = images as NonNullable<(typeof images)[number]>[];
      if (ok.length === 1) {
        const im = ok[0]!;
        blocks.push({
          type: 'image',
          foto: im.foto,
          alt: im.alt,
          ...(im.caption ? { caption: im.caption } : {}),
        });
      } else {
        blocks.push({ type: 'gallery', images: ok.map((im) => ({ foto: im.foto, alt: im.alt })) });
      }
      return;
    }

    if (lines[0]!.startsWith('## ') || lines[0] === '##') {
      const [title = '', toc] = lines[0]!
        .slice(2)
        .split(' | ')
        .map((s) => s.trim());
      if (!title) errors.push(`Blok ${n}: subjudul kosong.`);
      let bestFor: string | undefined;
      if (lines.length === 2 && /^terbaik untuk:/i.test(lines[1]!)) {
        bestFor = lines[1]!.replace(/^terbaik untuk:/i, '').trim() || undefined;
      } else if (lines.length > 1) {
        errors.push(
          `Blok ${n}: subjudul hanya satu baris (boleh ditambah satu baris "Terbaik untuk: ..."). Pisahkan paragraf berikutnya dengan baris kosong.`,
        );
      }
      blocks.push({
        type: 'heading',
        text: title,
        ...(toc ? { toc } : {}),
        ...(bestFor ? { bestFor } : {}),
      });
      return;
    }

    if (lines[0]!.startsWith('>>')) {
      const text = lines
        .map((l) => l.replace(/^>>?\s?/, ''))
        .join(' ')
        .trim();
      checkLinks(text, n, errors);
      blocks.push({ type: 'lead', text });
      return;
    }

    if (lines.every((l) => l.startsWith('>'))) {
      const text = lines
        .map((l) => l.replace(/^>\s?/, ''))
        .join(' ')
        .trim();
      checkLinks(text, n, errors);
      blocks.push({ type: 'quote', text });
      return;
    }

    if (lines.every((l) => l.startsWith('|'))) {
      const rows = lines.filter((l) => !TABLE_SEPARATOR.test(l)).map(cells);
      const [head, ...body] = rows;
      if (!head || body.length === 0) {
        errors.push(`Blok ${n}: tabel butuh baris judul kolom dan minimal satu baris isi.`);
        return;
      }
      if (body.some((r) => r.length !== head.length)) {
        errors.push(
          `Blok ${n}: jumlah kolom tiap baris tabel harus sama dengan baris judul (${head.length}).`,
        );
        return;
      }
      blocks.push({ type: 'table', head, rows: body });
      return;
    }

    if (lines.every((l) => /^-(\s|$)/.test(l))) {
      const items = lines.map((l) => l.slice(1).trim());
      if (items.some((t) => !t)) {
        errors.push(`Blok ${n}: ada butir daftar yang kosong.`);
        return;
      }
      checkLinks(items.join(' '), n, errors);
      blocks.push({ type: 'list', items });
      return;
    }

    checkLinks(lines.join(' '), n, errors);
    blocks.push({ type: 'paragraph', text: lines.join(' ') });
  });
  return { blocks, errors };
}

const imageLine = (im: { foto: string; alt: string; caption?: string }) =>
  `![${im.alt}](${im.foto}${im.caption ? ` "${im.caption.replace(/"/g, "'")}"` : ''})`;

/** Blok -> teks bertanda (kebalikan `parseBody`), untuk mengisi kotak isi di form. */
export function bodyToText(blocks: Block[]): string {
  return blocks
    .map((b) => {
      switch (b.type) {
        case 'lead':
          return `>> ${b.text}`;
        case 'heading':
          return [
            `## ${b.text}${b.toc && b.toc !== b.text ? ` | ${b.toc}` : ''}`,
            ...(b.bestFor ? [`Terbaik untuk: ${b.bestFor}`] : []),
          ].join('\n');
        case 'paragraph':
          return b.text;
        case 'quote':
          return `> ${b.text}`;
        case 'image':
          return imageLine(b);
        case 'gallery':
          return b.images.map(imageLine).join('\n');
        case 'list':
          return b.items.map((t) => `- ${t}`).join('\n');
        case 'table':
          return [b.head, ...b.rows].map((r) => `| ${r.join(' | ')} |`).join('\n');
        default:
          return '';
      }
    })
    .filter(Boolean)
    .join('\n\n');
}

/** Semua kunci gambar yang dipakai isi (untuk memastikan fotonya ada di Pustaka Media). */
export function bodyImageKeys(blocks: Block[]): string[] {
  const keys = new Set<string>();
  for (const b of blocks) {
    if (b.type === 'image') keys.add(b.foto);
    if (b.type === 'gallery') for (const im of b.images) keys.add(im.foto);
  }
  return [...keys];
}

/** Perkiraan lama baca (200 kata per menit, minimal 1). */
export function readMinutesOf(blocks: Block[]): number {
  let words = 0;
  const count = (s: string) => (words += s.split(/\s+/).filter(Boolean).length);
  for (const b of blocks) {
    if (b.type === 'table') [...b.head, ...b.rows.flat()].forEach(count);
    else if (b.type === 'gallery') b.images.forEach((im) => count(im.alt));
    else if (b.type === 'image') count(b.caption ?? '');
    else if (b.type === 'list') b.items.forEach((t) => count(stripRich(t)));
    else if (b.type === 'lead' || b.type === 'paragraph' || b.type === 'quote')
      count(stripRich(b.text));
    else count(b.text);
  }
  return Math.max(1, Math.round(words / 200));
}

/** Nilai kolom `posts.body` untuk disimpan (lama baca ikut disimpan agar daftar tidak perlu memuat isi). */
export const storedBody = (blocks: Block[]) => ({
  format: BODY_FORMAT,
  blocks,
  readMinutes: readMinutesOf(blocks),
});

/** Membaca kolom `posts.body` dengan aman: bentuk yang tidak dikenal menjadi daftar kosong. */
export function blocksOf(body: unknown): Block[] {
  if (!body || typeof body !== 'object') return [];
  const b = body as { format?: unknown; blocks?: unknown };
  return b.format === BODY_FORMAT && Array.isArray(b.blocks) ? (b.blocks as Block[]) : [];
}
