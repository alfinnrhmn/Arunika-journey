import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage, type RGB } from 'pdf-lib';
import { BUSINESS } from '../../content/business';

/**
 * Penyusun PDF sederhana di server (pdf-lib, tanpa peramban): A4, kop usaha, teks terlipat otomatis, baris
 * kunci-nilai, tabel, pindah halaman, dan kaki "Halaman i dari n". Dipakai ringkasan reservasi dan proposal Private
 * Trip (features/pdf). Font bawaan PDF (Helvetica, Times) hanya mengenal set WinAnsi; teks dibersihkan lewat
 * `pdfText` supaya karakter di luar set itu tidak menggagalkan pembuatan dokumen.
 */

const A4: [number, number] = [595.28, 841.89];
const MARGIN_X = 52;
const TOP = 72;
const BOTTOM = 64;

export const COLORS = {
  ink: rgb(0x2b / 255, 0x26 / 255, 0x23 / 255),
  ink2: rgb(0x5a / 255, 0x52 / 255, 0x4c / 255),
  line: rgb(0xd9 / 255, 0xd2 / 255, 0xc8 / 255),
  dawn: rgb(0x85 / 255, 0x49 / 255, 0x3e / 255),
  soft: rgb(0xec / 255, 0xd9 / 255, 0xd2 / 255),
  /** Hijau untuk keadaan sukses (mis. reservasi Confirmed): latar kotak dan teks judul kecilnya. */
  okSoft: rgb(0xdc / 255, 0xee / 255, 0xe1 / 255),
  ok: rgb(0x2f / 255, 0x6b / 255, 0x3d / 255),
  bg: rgb(0xf7 / 255, 0xf7 / 255, 0xf5 / 255),
};

// WinAnsi: ASCII cetak, Latin-1, dan 27 tanda tambahan (kutip lengkung, pisah, elipsis, euro, dst.).
const WIN_ANSI_EXTRA = new Set([
  0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152,
  0x017d, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a,
  0x0153, 0x017e, 0x0178,
]);
const REPLACE: Record<string, string> = {
  // Huruf Latin tanpa dekomposisi (nama Vietnam, Polandia, Turki, dll.): dipetakan ke huruf dasarnya.
  Đ: 'D',
  đ: 'd',
  Ł: 'L',
  ł: 'l',
  ı: 'i',
  Ħ: 'H',
  ħ: 'h',
  Ŧ: 'T',
  ŧ: 't',
  Œ: 'OE',
  œ: 'oe',
  '→': '->',
  '←': '<-',
  '≥': '>=',
  '≤': '<=',
  '−': '-',
  '‐': '-',
  '‑': '-',
  ' ': ' ',
  ' ': ' ',
  '​': '',
  '\t': ' ',
};
const encodable = (cp: number) =>
  (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff) || WIN_ANSI_EXTRA.has(cp);

/**
 * Teks -> hanya karakter WinAnsi. Huruf beraksen di luar Latin-1 kehilangan aksennya. Huruf atau angka yang tidak
 * bisa dituliskan sama sekali (CJK, Arab, Korea, dst.) menjadi '?' supaya hilangnya terlihat di dokumen, bukan lenyap
 * diam-diam; emoji, simbol, tanda gabung, dan karakter kontrol dibuang.
 */
export function pdfText(input: string): string {
  let out = '';
  for (const ch of input.normalize('NFC')) {
    if (ch === '\n') {
      out += ch;
      continue;
    }
    const cp = ch.codePointAt(0)!;
    if (encodable(cp)) out += ch;
    else if (REPLACE[ch] !== undefined) out += REPLACE[ch];
    else {
      const base = ch.normalize('NFKD').replace(/[̀-ͯ]/g, '');
      const kept = [...base].filter((c) => encodable(c.codePointAt(0)!)).join('');
      out += kept || (/[\p{L}\p{N}]/u.test(ch) ? '?' : '');
    }
  }
  return out;
}

export interface Fonts {
  sans: PDFFont;
  bold: PDFFont;
  serif: PDFFont;
  serifItalic: PDFFont;
}

export interface TextOpts {
  size?: number;
  font?: keyof Fonts;
  color?: RGB;
  /** Jarak kiri tambahan dari margin. */
  indent?: number;
  /** Lebar maksimal (bawaan: sampai margin kanan). */
  width?: number;
  lineHeight?: number;
  /** Jarak setelah paragraf. */
  after?: number;
}

export interface Column {
  label: string;
  /** Bagian lebar (relatif); kolom angka rata kanan. */
  weight: number;
  align?: 'left' | 'right';
}

export class PdfBuilder {
  readonly doc: PDFDocument;
  readonly fonts: Fonts;
  private readonly footer: string;
  page!: PDFPage;
  y = 0;

  private constructor(doc: PDFDocument, fonts: Fonts, footer: string) {
    this.doc = doc;
    this.fonts = fonts;
    this.footer = footer;
    this.addPage();
  }

  static async create(meta: { title: string; subject: string; footer: string; now?: Date }) {
    const doc = await PDFDocument.create();
    doc.setTitle(pdfText(meta.title), { showInWindowTitleBar: true });
    doc.setSubject(pdfText(meta.subject));
    doc.setAuthor(BUSINESS.brand);
    doc.setCreator(BUSINESS.brand);
    doc.setProducer(BUSINESS.brand);
    doc.setLanguage('id-ID');
    const now = meta.now ?? new Date();
    doc.setCreationDate(now);
    doc.setModificationDate(now);
    const fonts: Fonts = {
      sans: await doc.embedFont(StandardFonts.Helvetica),
      bold: await doc.embedFont(StandardFonts.HelveticaBold),
      serif: await doc.embedFont(StandardFonts.TimesRoman),
      serifItalic: await doc.embedFont(StandardFonts.TimesRomanItalic),
    };
    return new PdfBuilder(doc, fonts, pdfText(meta.footer));
  }

  get left() {
    return MARGIN_X;
  }
  get contentWidth() {
    return A4[0] - MARGIN_X * 2;
  }

  addPage() {
    this.page = this.doc.addPage(A4);
    this.y = A4[1] - TOP;
  }

  /** Pindah halaman bila sisa ruang kurang dari `height`. */
  ensure(height: number) {
    if (this.y - height < BOTTOM) this.addPage();
  }

  space(h: number) {
    this.y -= h;
  }

  /** Memecah teks menjadi baris yang muat di `width` (kata terlalu panjang dipotong per karakter). */
  wrap(text: string, font: PDFFont, size: number, width: number): string[] {
    const lines: string[] = [];
    for (const para of pdfText(text).split('\n')) {
      const words = para.split(/ +/).filter(Boolean);
      if (words.length === 0) {
        lines.push('');
        continue;
      }
      let line = '';
      for (let word of words) {
        while (font.widthOfTextAtSize(word, size) > width) {
          // Pencarian biner untuk potongan terpanjang yang muat (minimal 1 karakter agar selalu maju). Batas atas
          // dari lebar glyph tersempit, supaya kata ribuan huruf tidak memicu biaya kuadratik.
          let lo = 1;
          let hi = Math.min(word.length - 1, Math.ceil(width / (size * 0.15)) + 1);
          while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (font.widthOfTextAtSize(word.slice(0, mid), size) <= width) lo = mid;
            else hi = mid - 1;
          }
          const cut = lo;
          if (line) {
            lines.push(line);
            line = '';
          }
          lines.push(word.slice(0, cut));
          word = word.slice(cut);
        }
        const next = line ? `${line} ${word}` : word;
        if (font.widthOfTextAtSize(next, size) <= width) line = next;
        else {
          lines.push(line);
          line = word;
        }
      }
      lines.push(line);
    }
    return lines;
  }

  /** Paragraf terlipat; pindah halaman per baris bila perlu. */
  text(str: string, o: TextOpts = {}) {
    const size = o.size ?? 10;
    const font = this.fonts[o.font ?? 'sans'];
    const lh = o.lineHeight ?? size * 1.45;
    const x = MARGIN_X + (o.indent ?? 0);
    const width = o.width ?? this.contentWidth - (o.indent ?? 0);
    for (const line of this.wrap(str, font, size, width)) {
      this.ensure(lh);
      this.y -= lh;
      if (line) {
        this.page.drawText(line, {
          x,
          y: this.y + (lh - size) / 2 + 1,
          size,
          font,
          color: o.color ?? COLORS.ink,
        });
      }
    }
    this.y -= o.after ?? 0;
  }

  rule(color: RGB = COLORS.line, thickness = 0.75) {
    this.page.drawLine({
      start: { x: MARGIN_X, y: this.y },
      end: { x: A4[0] - MARGIN_X, y: this.y },
      thickness,
      color,
    });
  }

  /** Judul bagian: label kecil berwarna, garis, lalu jarak. Tidak dibiarkan sendirian di dasar halaman. */
  section(title: string) {
    this.ensure(64);
    this.space(18);
    this.text(title.toUpperCase(), { size: 8.5, font: 'bold', color: COLORS.dawn, after: 4 });
    this.rule();
    this.space(6);
  }

  /** Baris kunci-nilai (kunci 34% lebar, nilai terlipat). */
  rows(items: [string, string][], o: { keyWidth?: number; size?: number } = {}) {
    const size = o.size ?? 10;
    const keyW = o.keyWidth ?? this.contentWidth * 0.34;
    const lh = size * 1.45;
    for (const [k, v] of items) {
      const kl = this.wrap(k, this.fonts.sans, size, keyW - 10);
      const vl = this.wrap(v, this.fonts.sans, size, this.contentWidth - keyW);
      const n = Math.max(kl.length, vl.length);
      this.ensure(Math.min(n, 3) * lh + 8);
      for (let i = 0; i < n; i++) {
        if (i > 0) this.ensure(lh);
        const y = this.y - lh + (lh - size) / 2 + 1;
        if (kl[i])
          this.page.drawText(kl[i]!, {
            x: MARGIN_X,
            y,
            size,
            font: this.fonts.sans,
            color: COLORS.ink2,
          });
        if (vl[i])
          this.page.drawText(vl[i]!, {
            x: MARGIN_X + keyW,
            y,
            size,
            font: this.fonts.sans,
            color: COLORS.ink,
          });
        this.y -= lh;
      }
      this.space(4);
      this.page.drawLine({
        start: { x: MARGIN_X, y: this.y },
        end: { x: A4[0] - MARGIN_X, y: this.y },
        thickness: 0.4,
        color: COLORS.line,
      });
      this.space(4);
    }
  }

  /** Tabel sederhana; judul kolom diulang bila tabel pindah halaman. Baris `strong` dicetak tebal (mis. total). */
  table(cols: Column[], rows: { cells: string[]; strong?: boolean }[], o: { size?: number } = {}) {
    const size = o.size ?? 9.5;
    const lh = size * 1.45;
    const total = cols.reduce((a, c) => a + c.weight, 0);
    const widths = cols.map((c) => (c.weight / total) * this.contentWidth);
    const xs = widths.map((_, i) => MARGIN_X + widths.slice(0, i).reduce((a, w) => a + w, 0));
    const pad = 6;
    const drawRow = (cells: string[], font: PDFFont, color: RGB, isHeader = false) => {
      const wrapped = cells.map((c, i) => this.wrap(c, font, size, widths[i]! - pad * 2));
      const n = Math.max(1, ...wrapped.map((w) => w.length));
      const h = n * lh + pad;
      if (this.y - h < BOTTOM) {
        this.addPage();
        if (!isHeader) header();
      }
      if (isHeader) {
        this.page.drawRectangle({
          x: MARGIN_X,
          y: this.y - h,
          width: this.contentWidth,
          height: h,
          color: COLORS.bg,
        });
      }
      wrapped.forEach((lines, i) => {
        lines.forEach((line, j) => {
          const w = font.widthOfTextAtSize(line, size);
          const x = cols[i]!.align === 'right' ? xs[i]! + widths[i]! - pad - w : xs[i]! + pad;
          this.page.drawText(line, {
            x,
            y: this.y - pad / 2 - (j + 1) * lh + (lh - size) / 2 + 1,
            size,
            font,
            color,
          });
        });
      });
      this.y -= h;
      this.page.drawLine({
        start: { x: MARGIN_X, y: this.y },
        end: { x: A4[0] - MARGIN_X, y: this.y },
        thickness: 0.4,
        color: COLORS.line,
      });
    };
    const header = () =>
      drawRow(
        cols.map((c) => c.label),
        this.fonts.bold,
        COLORS.ink2,
        true,
      );
    this.ensure(lh * 3);
    header();
    for (const r of rows)
      drawRow(r.cells, r.strong ? this.fonts.bold : this.fonts.sans, COLORS.ink);
  }

  /** Kotak sorotan (mis. status atau total) dengan judul kecil dan isi besar. `tone: 'ok'` mewarnainya hijau. */
  callout(label: string, value: string, note?: string, tone: 'default' | 'ok' = 'default') {
    const noteLines = note ? this.wrap(note, this.fonts.sans, 9, this.contentWidth - 28) : [];
    const h = 50 + noteLines.length * 13;
    this.ensure(h + 8);
    this.page.drawRectangle({
      x: MARGIN_X,
      y: this.y - h,
      width: this.contentWidth,
      height: h,
      color: tone === 'ok' ? COLORS.okSoft : COLORS.soft,
    });
    this.page.drawText(pdfText(label).toUpperCase(), {
      x: MARGIN_X + 14,
      y: this.y - 18,
      size: 8,
      font: this.fonts.bold,
      color: tone === 'ok' ? COLORS.ok : COLORS.dawn,
    });
    this.page.drawText(pdfText(value), {
      x: MARGIN_X + 14,
      y: this.y - 38,
      size: 16,
      font: this.fonts.serif,
      color: COLORS.ink,
    });
    noteLines.forEach((line, i) =>
      this.page.drawText(line, {
        x: MARGIN_X + 14,
        y: this.y - 54 - i * 13,
        size: 9,
        font: this.fonts.sans,
        color: COLORS.ink2,
      }),
    );
    this.y -= h + 8;
  }

  /** Kop usaha (dipanggil sekali di awal) dan judul dokumen. */
  masthead(title: string, subtitle: string) {
    const f = this.fonts;
    this.page.drawText(pdfText(BUSINESS.brand), {
      x: MARGIN_X,
      y: this.y,
      size: 18,
      font: f.serif,
      color: COLORS.ink,
    });
    const right = [
      BUSINESS.legalName,
      BUSINESS.address,
      `${BUSINESS.email} · WA ${BUSINESS.whatsapp.display}`,
    ].map(pdfText);
    right.forEach((line, i) => {
      const w = f.sans.widthOfTextAtSize(line, 8);
      this.page.drawText(line, {
        x: A4[0] - MARGIN_X - w,
        y: this.y + 8 - i * 11,
        size: 8,
        font: f.sans,
        color: COLORS.ink2,
      });
    });
    this.space(26);
    this.rule(COLORS.dawn, 1.2);
    this.space(30);
    this.text(title, { size: 22, font: 'serif', lineHeight: 26, after: 2 });
    this.text(subtitle, { size: 10, color: COLORS.ink2, after: 6 });
  }

  /** Menambah kaki di setiap halaman lalu mengembalikan berkas PDF. */
  async finish(): Promise<Uint8Array> {
    const pages = this.doc.getPages();
    pages.forEach((p, i) => {
      const label = `Halaman ${i + 1} dari ${pages.length}`;
      p.drawLine({
        start: { x: MARGIN_X, y: 44 },
        end: { x: A4[0] - MARGIN_X, y: 44 },
        thickness: 0.5,
        color: COLORS.line,
      });
      p.drawText(this.footer, {
        x: MARGIN_X,
        y: 30,
        size: 7.5,
        font: this.fonts.sans,
        color: COLORS.ink2,
      });
      const w = this.fonts.sans.widthOfTextAtSize(label, 7.5);
      p.drawText(label, {
        x: A4[0] - MARGIN_X - w,
        y: 30,
        size: 7.5,
        font: this.fonts.sans,
        color: COLORS.ink2,
      });
    });
    return this.doc.save({ useObjectStreams: true });
  }
}

/** Respons unduhan PDF: data pribadi, jadi tidak di-cache bersama dan tidak diindeks. */
export function pdfResponse(bytes: Uint8Array, filename: string, inline = false) {
  const safe = filename.replace(/[^A-Za-z0-9._-]/g, '-');
  return new Response(bytes as unknown as BodyInit, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${safe}"`,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
