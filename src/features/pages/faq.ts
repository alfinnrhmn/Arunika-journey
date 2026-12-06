/**
 * FAQ yang bisa disunting dari dashboard (Halaman). Format teks di editor, satu butir per blok:
 *
 *   ## kategori | Pertanyaan?        (Pusat Bantuan: kategori wajib)
 *   ## Pertanyaan?                    (Tentang Kami: tanpa kategori)
 *   Jawaban, boleh beberapa baris (digabung menjadi satu paragraf).
 *
 * Penanda teks yang diurai aman di Pusat Bantuan (tanpa HTML mentah): **tebal**  *miring*  [teks](/jalur).
 * Butir pertama terbuka saat halaman dimuat. Fungsi di sini murni (tanpa database) agar mudah diuji.
 */
export const FAQ_MAX_ITEMS = 40;
export const FAQ_Q_MIN = 5;
export const FAQ_Q_MAX = 200;
export const FAQ_A_MIN = 10;
export const FAQ_A_MAX = 1500;
export const FAQ_TEXT_MAX = 60_000;

export interface FaqEntry {
  category?: string;
  q: string;
  a: string;
}

export interface FaqParse {
  items: FaqEntry[];
  errors: { line: number; message: string }[];
}

/** `categories` kosong/undefined = tanpa kategori. */
export function parseFaqText(text: string, categories?: readonly string[]): FaqParse {
  const errors: FaqParse['errors'] = [];
  const items: FaqEntry[] = [];
  const err = (line: number, message: string) => errors.push({ line, message });
  if (text.length > FAQ_TEXT_MAX) {
    return { items: [], errors: [{ line: 1, message: 'Teks terlalu panjang' }] };
  }
  type Draft = { line: number; category?: string; q: string; a: string[] };
  let cur: Draft | null = null;
  // Setelah header yang salah, baris jawabannya dilewati agar galat tidak berlipat.
  let skipping = false;
  const flush = () => {
    if (!cur) return;
    const a = cur.a.join(' ').replace(/\s+/g, ' ').trim();
    if (a.length < FAQ_A_MIN) err(cur.line, `Jawaban minimal ${FAQ_A_MIN} huruf`);
    else if (a.length > FAQ_A_MAX) err(cur.line, `Jawaban maksimal ${FAQ_A_MAX} karakter`);
    else items.push({ ...(cur.category ? { category: cur.category } : {}), q: cur.q, a });
    cur = null;
  };
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  lines.forEach((raw, i) => {
    const n = i + 1;
    const line = raw.trim();
    if (line.startsWith('##')) {
      flush();
      skipping = true;
      let head = line.slice(2).trim();
      let category: string | undefined;
      if (categories && categories.length > 0) {
        const bar = head.indexOf('|');
        if (bar < 0) {
          err(n, `Awali dengan kategori: "## ${categories[0]} | Pertanyaan"`);
          return;
        }
        category = head.slice(0, bar).trim().toLowerCase();
        head = head.slice(bar + 1).trim();
        if (!categories.includes(category)) {
          err(n, `Kategori "${category}" tidak dikenal. Pilihan: ${categories.join(', ')}`);
          return;
        }
      }
      const q = head.replace(/\s+/g, ' ');
      if (q.length < FAQ_Q_MIN) return err(n, `Pertanyaan minimal ${FAQ_Q_MIN} huruf`);
      if (q.length > FAQ_Q_MAX) return err(n, `Pertanyaan maksimal ${FAQ_Q_MAX} karakter`);
      cur = { line: n, category, q, a: [] };
      skipping = false;
      return;
    }
    if (!line || skipping) return;
    if (!cur) return err(n, 'Teks ini belum punya pertanyaan di atasnya (awali dengan "## ")');
    cur.a.push(line);
  });
  flush();
  if (items.length === 0 && errors.length === 0) err(1, 'Isi minimal satu pertanyaan');
  if (items.length > FAQ_MAX_ITEMS) err(1, `Maksimal ${FAQ_MAX_ITEMS} pertanyaan`);
  errors.sort((a, b) => a.line - b.line);
  return { items, errors };
}

export function faqToText(items: readonly FaqEntry[], withCategory: boolean): string {
  return items
    .map((it) => `## ${withCategory ? `${it.category ?? 'umum'} | ` : ''}${it.q}\n${it.a}`)
    .join('\n\n');
}
