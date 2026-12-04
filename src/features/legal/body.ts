import type { BadgeTone, LegalBlock, LegalSection } from '../../content/legal';

/**
 * Isi dokumen legal yang bisa diubah (Syarat dan Ketentuan, Kebijakan Privasi, Pembatalan dan Refund) ditulis sebagai
 * teks bertanda dan disimpan apa adanya di `legal_documents.body` per versi. Bingkai halaman (judul, ajakan, dokumen
 * terkait) tetap di src/content/legal.ts. Tanpa HTML: teks dirender lewat komponen Inline (hanya **tebal**, *miring*,
 * [tautan](/jalur)).
 *
 *   * Butir ringkasan                        (sebelum pasal pertama; menjadi "Ringkasan singkat")
 *   Paragraf pembuka                         (sebelum pasal pertama)
 *   # Judul *pasal* | Label daftar isi {#jangkar}
 *   1.1 Teks butir pasal
 *   [Pending Payment|pending] Penjelasan     (daftar status; nada: ok, pending, full, default)
 *   - Kunci: Nilai                           (baris kunci-nilai)
 *   | Kolom | #Kolom angka |                  (tabel; baris pertama judul; " // " = pindah baris di sel)
 *   Tabel: keterangan                         (baris opsional tepat sebelum tabel)
 *   1) Judul langkah | Penjelasan            (langkah berurutan)
 *   Catatan: teks                             (catatan kecil)
 *
 * Baris berurutan sejenis menjadi satu blok; baris kosong memisahkan blok. Baris teks biasa di dalam pasal
 * menyambung teks baris sebelumnya.
 */

export const MAX_LEGAL_CHARS = 120_000;
export const MAX_SECTIONS = 60;

export interface LegalBody {
  summary: string[];
  intro: string;
  sections: LegalSection[];
}
export interface ParsedLegal extends LegalBody {
  errors: string[];
}

const TONES: readonly BadgeTone[] = ['ok', 'pending', 'full', 'default'];
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RE = {
  heading: /^#\s+(.+?)(?:\s+\|\s+(.+?))?(?:\s+\{#([^}\s]+)\})?$/,
  clause: /^(\d+(?:\.\d+)+)\s+(.+)$/,
  status: /^\[([^\]|]+)\|([a-z]+)\]\s+(.+)$/,
  row: /^-\s+(.+?):\s+(.+)$/,
  table: /^\|.*\|$/,
  caption: /^Tabel:\s+(.+)$/,
  step: /^\d+\)\s+(.+?)\s+\|\s+(.+)$/,
  note: /^Catatan:\s+(.+)$/,
  summary: /^\*\s+(.+)$/,
};

const cellsOf = (line: string) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim().replace(/\s+\/\/\s+/g, '\n'));
const TABLE_SEPARATOR = /^\|?[\s:|-]+\|?$/;

const slugId = (text: string) =>
  text
    .replace(/[*_[\]()]/g, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');

/** Teks bertanda -> ringkasan, pembuka, dan pasal. Galat dikumpulkan dengan nomor baris. */
export function parseLegal(input: string): ParsedLegal {
  const errors: string[] = [];
  const summary: string[] = [];
  const introParts: string[] = [];
  const sections: LegalSection[] = [];
  const text = input.replace(/\r\n?/g, '\n');
  if (text.length > MAX_LEGAL_CHARS) {
    return {
      summary,
      intro: '',
      sections,
      errors: [
        `Isi terlalu panjang (maksimal ${MAX_LEGAL_CHARS.toLocaleString('id-ID')} karakter).`,
      ],
    };
  }

  let section: LegalSection | null = null;
  // Blok yang sedang dibangun dan cara menyambung baris lanjutan ke teks terakhirnya.
  let open: LegalBlock | null = null;
  let pendingCaption: string | null = null;
  let tableRows: string[][] | null = null;
  let tableLine = 0;

  const closeTable = () => {
    if (!tableRows || !section) return;
    const [head, ...rows] = tableRows;
    const numeric: number[] = [];
    const cleanHead = (head ?? []).map((h, i) => {
      if (h.startsWith('#')) {
        numeric.push(i);
        return h.slice(1).trim();
      }
      return h;
    });
    if (rows.length === 0)
      errors.push(`Baris ${tableLine}: tabel butuh judul kolom dan minimal satu baris isi.`);
    else if (rows.some((r) => r.length !== cleanHead.length)) {
      errors.push(`Baris ${tableLine}: setiap baris tabel harus punya ${cleanHead.length} kolom.`);
    }
    const block: LegalBlock = {
      type: 'table',
      ...(pendingCaption ? { caption: pendingCaption } : {}),
      head: cleanHead,
      rows,
      ...(numeric.length ? { numeric } : {}),
    };
    section.blocks.push(block);
    tableRows = null;
    pendingCaption = null;
  };
  const close = () => {
    closeTable();
    open = null;
  };

  const lines = text.split('\n');
  lines.forEach((raw, i) => {
    const n = i + 1;
    const line = raw.trim();
    if (!line) {
      close();
      return;
    }
    let m: RegExpExecArray | null;

    if ((m = RE.heading.exec(line))) {
      close();
      if (pendingCaption) errors.push(`Baris ${n}: "Tabel:" harus tepat sebelum tabel.`);
      pendingCaption = null;
      const heading = m[1]!.trim();
      const toc = m[2]?.trim();
      const id = m[3] ?? (slugId(toc ?? heading) || `pasal-${sections.length + 1}`);
      if (!ID.test(id))
        errors.push(
          `Baris ${n}: jangkar "${id}" hanya boleh huruf kecil, angka, dan tanda hubung.`,
        );
      else if (sections.some((s) => s.id === id))
        errors.push(`Baris ${n}: jangkar "${id}" sudah dipakai pasal lain.`);
      section = { id, heading, ...(toc ? { tocTitle: toc } : {}), blocks: [] };
      sections.push(section);
      return;
    }

    if (!section) {
      if ((m = RE.summary.exec(line))) summary.push(m[1]!.trim());
      else introParts.push(line);
      return;
    }

    if (RE.table.test(line)) {
      if (open) open = null;
      if (!tableRows) {
        tableRows = [];
        tableLine = n;
      }
      if (!TABLE_SEPARATOR.test(line)) tableRows.push(cellsOf(line));
      return;
    }
    closeTable();

    if ((m = RE.caption.exec(line))) {
      open = null;
      pendingCaption = m[1]!.trim();
      return;
    }
    if (pendingCaption) {
      errors.push(`Baris ${n}: "Tabel:" harus tepat sebelum tabel.`);
      pendingCaption = null;
    }

    const last = open as LegalBlock | null;
    if ((m = RE.clause.exec(line))) {
      const block: LegalBlock = { type: 'clause', no: m[1]!, text: m[2]!.trim() };
      section.blocks.push(block);
      open = block;
    } else if ((m = RE.status.exec(line))) {
      const tone = m[2] as BadgeTone;
      if (!TONES.includes(tone))
        errors.push(
          `Baris ${n}: nada lencana "${m[2]}" tidak dikenal (ok, pending, full, default).`,
        );
      const item = { badge: m[1]!.trim(), tone, text: m[3]!.trim() };
      if (last?.type === 'statuses') last.items.push(item);
      else {
        const block: LegalBlock = { type: 'statuses', items: [item] };
        section.blocks.push(block);
        open = block;
      }
    } else if ((m = RE.row.exec(line))) {
      const item = { k: m[1]!.trim(), v: m[2]!.trim() };
      if (last?.type === 'rows') last.items.push(item);
      else {
        const block: LegalBlock = { type: 'rows', items: [item] };
        section.blocks.push(block);
        open = block;
      }
    } else if ((m = RE.step.exec(line))) {
      const item = { title: m[1]!.trim(), text: m[2]!.trim() };
      if (last?.type === 'steps') last.items.push(item);
      else {
        const block: LegalBlock = { type: 'steps', items: [item] };
        section.blocks.push(block);
        open = block;
      }
    } else if ((m = RE.note.exec(line))) {
      const block: LegalBlock = { type: 'note', text: m[1]!.trim() };
      section.blocks.push(block);
      open = block;
    } else if (last && (last.type === 'clause' || last.type === 'note')) {
      last.text = `${last.text} ${line}`;
    } else if (last && (last.type === 'statuses' || last.type === 'steps')) {
      const item = last.items[last.items.length - 1]!;
      item.text = `${item.text} ${line}`;
    } else if (last && last.type === 'rows') {
      const item = last.items[last.items.length - 1]!;
      item.v = `${item.v} ${line}`;
    } else {
      errors.push(
        `Baris ${n}: baris tidak dikenali. Awali dengan nomor butir (mis. "1.1 "), atau pakai penanda lain di bantuan.`,
      );
    }
  });
  close();
  if (pendingCaption) errors.push('Baris terakhir: "Tabel:" harus tepat sebelum tabel.');

  if (sections.length === 0)
    errors.push('Dokumen belum punya pasal. Awali pasal dengan "# Judul".');
  if (sections.length > MAX_SECTIONS) errors.push(`Paling banyak ${MAX_SECTIONS} pasal.`);
  for (const s of sections) {
    if (s.blocks.length === 0) errors.push(`Pasal "${s.heading}" masih kosong.`);
  }
  return { summary, intro: introParts.join(' '), sections, errors };
}

const cellText = (c: string) => c.replace(/\n/g, ' // ');

/** Kebalikan `parseLegal` (untuk mengisi form dan membuat versi awal dari teks bawaan). */
export function legalToText(body: LegalBody): string {
  const out: string[] = [];
  if (body.summary.length) out.push(body.summary.map((s) => `* ${s}`).join('\n'));
  if (body.intro) out.push(body.intro);
  for (const s of body.sections) {
    const parts: string[] = [`# ${s.heading}${s.tocTitle ? ` | ${s.tocTitle}` : ''} {#${s.id}}`];
    let clauses: string[] = [];
    const flush = () => {
      if (clauses.length) parts.push(clauses.join('\n'));
      clauses = [];
    };
    for (const b of s.blocks) {
      if (b.type === 'clause') {
        clauses.push(`${b.no} ${b.text}`);
        continue;
      }
      flush();
      switch (b.type) {
        case 'statuses':
          parts.push(b.items.map((x) => `[${x.badge}|${x.tone}] ${x.text}`).join('\n'));
          break;
        case 'rows':
          parts.push(b.items.map((x) => `- ${x.k}: ${x.v}`).join('\n'));
          break;
        case 'steps':
          parts.push(b.items.map((x, i) => `${i + 1}) ${x.title} | ${x.text}`).join('\n'));
          break;
        case 'note':
          parts.push(`Catatan: ${b.text}`);
          break;
        case 'table': {
          const head = b.head.map((h, i) => (b.numeric?.includes(i) ? `#${h}` : h));
          const rows = [head, ...b.rows].map((r) => `| ${r.map(cellText).join(' | ')} |`);
          parts.push([...(b.caption ? [`Tabel: ${b.caption}`] : []), ...rows].join('\n'));
          break;
        }
        default:
          // Blok lain (mis. milik Legalitas) tidak dipakai dokumen yang bisa diubah.
          break;
      }
    }
    flush();
    out.push(parts.join('\n\n'));
  }
  return out.join('\n\n');
}
