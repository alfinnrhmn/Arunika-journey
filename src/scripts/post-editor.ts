// Editor isi Post (dashboard). Tampilan menyerupai artikel (subjudul, paragraf, daftar, kutipan, gambar, tabel), tetapi
// yang dikirim ke server tetap teks bertanda di kotak `#isi` (lihat features/journal/body.ts). Server mengurai dan
// memeriksa ulang semuanya, jadi editor ini hanya pengantar: tidak ada HTML yang disimpan atau dipercaya.
//
// Alur: teks bertanda -> blok (parseBody) -> elemen editor; setiap perubahan: elemen editor -> teks bertanda -> `#isi`.
// Bila teks yang dimuat punya galat (mis. dikembalikan server setelah gagal simpan), editor tidak dipakai dan kotak
// teks tetap tampil, supaya tidak ada tulisan yang hilang diam-diam.
import type { Block } from '../content/journal';
import { parseBody } from '../features/journal/body';
import { pickPhoto } from './media-picker';
import { escapeRich, parseRich, safeHref, type RichNode } from '../features/journal/inline';

// execCommand dan queryCommandState dinyatakan usang di tipe DOM, tetapi masih satu-satunya cara baku untuk
// menyunting teks kaya tanpa pustaka; semua peramban utama mendukungnya.
const legacy = document as unknown as {
  execCommand(command: string, showUI?: boolean, value?: string): boolean;
  queryCommandState(command: string): boolean;
};

type Kind = 'p' | 'lead' | 'h' | 'q' | 'list' | 'other';

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...kids: (Node | string)[]
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...kids);
  return node;
};

function inlineInto(parent: Node, nodes: RichNode[]) {
  for (const n of nodes) {
    if (n.t === 'text') parent.appendChild(document.createTextNode(n.v));
    else if (n.t === 'a') {
      const a = el('a', { href: n.href });
      inlineInto(a, n.c);
      parent.appendChild(a);
    } else {
      const tag = n.t === 'b' ? 'b' : n.t === 'i' ? 'i' : 'u';
      const x = el(tag);
      inlineInto(x, n.c);
      parent.appendChild(x);
    }
  }
}

const rich = (tag: 'p' | 'blockquote' | 'li', text: string, cls = '') => {
  const node = el(tag, cls ? { class: cls } : {});
  inlineInto(node, parseRich(text));
  return node;
};

/** Teks di dalam elemen editor -> teks bertanda (satu baris). */
function inlineOf(node: Node): string {
  let out = '';
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      out += escapeRich((child.textContent ?? '').replace(/\s+/g, ' '));
      continue;
    }
    if (!(child instanceof HTMLElement)) continue;
    const tag = child.tagName;
    if (tag === 'BR') {
      out += ' ';
      continue;
    }
    const inner = inlineOf(child);
    const mark =
      tag === 'B' || tag === 'STRONG'
        ? '**'
        : tag === 'I' || tag === 'EM'
          ? '*'
          : tag === 'U'
            ? '__'
            : '';
    if (mark) {
      const core = inner.trim();
      if (!core) {
        out += inner;
        continue;
      }
      const lead = inner.slice(0, inner.length - inner.trimStart().length);
      const trail = inner.slice(inner.trimEnd().length);
      out += `${lead}${mark}${core}${mark}${trail}`;
    } else if (tag === 'A') {
      const href = safeHref(child.getAttribute('href') ?? '');
      // Kurung dalam alamat akan memotong penanda tautan, jadi ditulis sebagai %28 dan %29.
      const url = href?.replace(/\(/g, '%28').replace(/\)/g, '%29');
      out += url && inner.trim() ? `[${inner}](${url})` : inner;
    } else {
      out += inner;
    }
  }
  return out;
}

const tidy = (s: string) =>
  s
    .replace(/\*\*\*\*/g, '')
    .replace(/____/g, '')
    .replace(/\s+/g, ' ')
    .trim();
const plain = (node: Node) => (node.textContent ?? '').replace(/\s+/g, ' ').trim();

/** Seluruh editor -> teks bertanda. */
export function serialize(root: HTMLElement): string {
  const out: string[] = [];
  walk(root, out);
  return out.join('\n\n');
}

const BLOCKY = 'ul,ol,h1,h2,h3,h4,h5,h6,blockquote,figure,table';

function walk(parent: HTMLElement, out: string[]) {
  for (const node of Array.from(parent.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = tidy(escapeRich(node.textContent ?? ''));
      if (t) out.push(t);
      continue;
    }
    if (!(node instanceof HTMLElement)) continue;
    const tag = node.tagName;
    // Chrome kadang menaruh daftar di dalam <p>; isinya dibaca sebagai blok sendiri.
    if ((tag === 'P' || tag === 'DIV') && node.querySelector(`:scope > :is(${BLOCKY})`)) {
      walk(node, out);
      continue;
    }
    if (/^H[1-6]$/.test(tag)) {
      const text = plain(node);
      if (!text) continue;
      const toc = node.dataset.toc && node.dataset.toc !== text ? ` | ${node.dataset.toc}` : '';
      const best = node.dataset.best ? `\nTerbaik untuk: ${node.dataset.best}` : '';
      out.push(`## ${text}${toc}${best}`);
    } else if (tag === 'BLOCKQUOTE') {
      const t = tidy(inlineOf(node));
      if (t) out.push(`> ${t}`);
    } else if (tag === 'UL' || tag === 'OL') {
      const items = Array.from(node.querySelectorAll(':scope > li'))
        .map((li) => tidy(inlineOf(li)))
        .filter(Boolean);
      if (items.length) out.push(items.map((t) => `- ${t}`).join('\n'));
    } else if (tag === 'FIGURE') {
      const images: { foto: string; alt: string }[] = JSON.parse(node.dataset.images || 'null') ?? [
        { foto: node.dataset.foto ?? '', alt: node.dataset.alt ?? '' },
      ];
      const cap = plain(node.querySelector('figcaption') ?? document.createTextNode('')).replace(
        /"/g,
        "'",
      );
      const lines = images
        .filter((im) => im.foto)
        .map((im, _i, all) => {
          const alt = im.alt.replace(/[[\]]/g, '').trim() || 'Foto';
          return `![${alt}](${im.foto}${all.length === 1 && cap ? ` "${cap}"` : ''})`;
        });
      if (lines.length) out.push(lines.join('\n'));
    } else if (tag === 'TABLE') {
      const rows = Array.from(node.querySelectorAll('tr'))
        .map((tr) =>
          Array.from(tr.querySelectorAll('th,td')).map((c) => plain(c).replace(/\|/g, '/') || '·'),
        )
        .filter((r) => r.length);
      const width = rows[0]?.length ?? 0;
      if (rows.length >= 2 && width) {
        out.push(
          rows
            .map((r) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? '·').join(' | ')} |`)
            .join('\n'),
        );
      }
    } else {
      const t = tidy(inlineOf(node));
      if (t) out.push(node.classList.contains('ed-lead') ? `>> ${t}` : t);
    }
  }
}

function figure(foto: string, alt: string, caption: string, src: string) {
  const fig = el(
    'figure',
    { class: 'ed-img', contenteditable: 'false', 'data-foto': foto, 'data-alt': alt },
    el('div', { class: 'ed-ph' }, el('img', { src, alt, loading: 'lazy' })),
    el('figcaption', {
      class: 'ed-cap',
      contenteditable: 'true',
      'data-ph': 'Keterangan foto (opsional)',
    }),
    el(
      'div',
      { class: 'ed-swap', contenteditable: 'false' },
      el('button', { type: 'button', 'data-swap': 'pick' }, 'Pilih foto'),
      el('button', { type: 'button', 'data-swap': 'upload' }, 'Upload foto'),
    ),
    el('button', { class: 'ed-x', type: 'button', 'aria-label': 'Hapus gambar' }, '×'),
  );
  fig.querySelector('figcaption')!.textContent = caption;
  return fig;
}

function table(head: string[], rows: string[][]) {
  const t = el('table', { class: 'ed-tbl' });
  const tr = (cells: string[], tag: 'th' | 'td') =>
    el('tr', {}, ...cells.map((c) => el(tag, {}, c)));
  t.append(el('tbody', {}, tr(head, 'th'), ...rows.map((r) => tr(r, 'td'))));
  return t;
}

function blockEl(b: Block, mediaBase: string): HTMLElement | null {
  switch (b.type) {
    case 'lead':
      return rich('p', b.text, 'ed-lead');
    case 'paragraph':
      return rich('p', b.text);
    case 'quote':
      return rich('blockquote', b.text);
    case 'heading': {
      const h = el('h3', {}, b.text);
      if (b.toc) h.dataset.toc = b.toc;
      if (b.bestFor) h.dataset.best = b.bestFor;
      return h;
    }
    case 'list':
      return el('ul', {}, ...b.items.map((t) => rich('li', t)));
    case 'image':
      return figure(b.foto, b.alt, b.caption ?? '', mediaBase + b.foto);
    case 'gallery': {
      const fig = el(
        'figure',
        { class: 'ed-gal', contenteditable: 'false', 'data-images': JSON.stringify(b.images) },
        el(
          'div',
          { class: 'ed-duo' },
          ...b.images.map((im) => el('img', { src: mediaBase + im.foto, alt: im.alt })),
        ),
        el('button', { class: 'ed-x', type: 'button', 'aria-label': 'Hapus gambar' }, '×'),
      );
      return fig;
    }
    case 'table':
      return table(b.head, b.rows);
    default:
      return null;
  }
}

const KIND_OF: Record<string, Kind> = {
  P: 'p',
  H1: 'h',
  H2: 'h',
  H3: 'h',
  BLOCKQUOTE: 'q',
  UL: 'list',
  OL: 'list',
};

export function initPostEditor(form: HTMLFormElement): void {
  const area = form.querySelector<HTMLTextAreaElement>('#isi');
  const root = form.querySelector<HTMLElement>('#pf-editor');
  if (!area || !root) return;
  const mediaBase = form.dataset.mediaBase ?? '/';

  const parsed = parseBody(area.value);
  if (parsed.errors.length > 0) {
    // Tulisan yang belum valid tetap bisa diperbaiki di kotak teks.
    root.hidden = true;
    area.hidden = false;
    form.querySelector<HTMLElement>('[data-raw-note]')?.removeAttribute('hidden');
    form.querySelector<HTMLElement>('.ed-tools')?.setAttribute('hidden', '');
    return;
  }
  area.hidden = true;
  root.hidden = false;
  legacy.execCommand('defaultParagraphSeparator', false, 'p');

  const fill = () => {
    root.replaceChildren(
      ...parsed.blocks.map((b) => blockEl(b, mediaBase)).filter((n): n is HTMLElement => !!n),
    );
    if (!root.firstChild) root.append(el('p', {}, el('br')));
  };
  fill();

  const stamp = () => {
    area.value = serialize(root);
    root.toggleAttribute(
      'data-empty',
      !root.textContent?.trim() && !root.querySelector('figure,table'),
    );
  };
  // Perubahan lewat tombol: perbarui kotak isi, lalu beri tahu form (penghitung kata, daftar periksa).
  const commit = () => root.dispatchEvent(new Event('input', { bubbles: true }));
  stamp();
  root.addEventListener('input', stamp);
  form.addEventListener('submit', stamp);

  // ---- Blok di tempat kursor ----
  const within = (n: Node | null): n is Node => !!n && root.contains(n);
  const topBlock = (n: Node | null): HTMLElement | null => {
    let cur: Node | null = n;
    while (cur && cur.parentNode !== root) cur = cur.parentNode;
    return cur instanceof HTMLElement ? cur : null;
  };
  const currentBlock = (): HTMLElement | null => {
    const sel = window.getSelection();
    return sel && within(sel.anchorNode) ? topBlock(sel.anchorNode) : null;
  };
  const kindOf = (b: HTMLElement | null): Kind => {
    if (!b) return 'p';
    if (b.tagName === 'P' && b.classList.contains('ed-lead')) return 'lead';
    return KIND_OF[b.tagName] ?? 'other';
  };
  const caret = (node: Node, end = true) => {
    const r = document.createRange();
    r.selectNodeContents(node);
    r.collapse(!end);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  };

  // ---- Bilah alat ----
  const bar = form.querySelector<HTMLElement>('.ed-tools');
  const blockSel = form.querySelector<HTMLSelectElement>('#pf-block');
  const inlineBtns = Array.from(bar?.querySelectorAll<HTMLButtonElement>('[data-cmd]') ?? []);
  const linkBtn = bar?.querySelector<HTMLButtonElement>('[data-panel-open="link"]');

  const refresh = () => {
    const block = currentBlock();
    const kind = kindOf(block);
    if (blockSel && block) blockSel.value = kind === 'list' || kind === 'other' ? 'p' : kind;
    const inlineOk = !block || (kind !== 'h' && kind !== 'other');
    for (const b of inlineBtns) {
      b.disabled = !inlineOk;
      let on = false;
      try {
        on = inlineOk && legacy.queryCommandState(b.dataset.cmd ?? '');
      } catch {
        on = false;
      }
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
    if (linkBtn) linkBtn.disabled = !inlineOk;
  };
  document.addEventListener('selectionchange', () => {
    if (document.querySelector('#pf-editor') === root) refresh();
  });

  // Tombol bilah alat tidak boleh mengambil fokus dari editor.
  bar?.addEventListener('mousedown', (ev) => {
    const t = ev.target as HTMLElement;
    if (t.closest('button') && !t.closest('select')) ev.preventDefault();
  });

  const ensureCaret = () => {
    if (currentBlock()) return;
    root.focus();
    const last = root.lastElementChild;
    if (last) caret(last);
  };

  for (const btn of inlineBtns) {
    btn.addEventListener('click', () => {
      ensureCaret();
      legacy.execCommand(btn.dataset.cmd ?? '');
      commit();
      refresh();
    });
  }

  bar?.querySelector('[data-list]')?.addEventListener('click', () => {
    ensureCaret();
    legacy.execCommand('insertUnorderedList');
    // Chrome menaruh <ul> di dalam <p> kosong: keluarkan supaya daftar menjadi blok sendiri.
    for (const wrap of Array.from(root.querySelectorAll(':scope > p'))) {
      const only = wrap.children.length === 1 ? wrap.firstElementChild : null;
      if (
        only &&
        /^(UL|OL)$/.test(only.tagName) &&
        !wrap.textContent?.replace(only.textContent ?? '', '').trim()
      ) {
        const li =
          window.getSelection()?.anchorNode?.parentElement?.closest('li') ??
          only.querySelector('li:last-child');
        wrap.replaceWith(only);
        if (li) caret(li);
      }
    }
    commit();
    refresh();
  });

  const setKind = (kind: Kind) => {
    ensureCaret();
    const old = currentBlock();
    if (!old) return;
    // Foto dan tabel bukan blok teks: mengubah jenisnya akan membuang isinya.
    if (kindOf(old) === kind || kindOf(old) === 'other') return;
    const tag = kind === 'h' ? 'h3' : kind === 'q' ? 'blockquote' : 'p';
    const next = el(tag, kind === 'lead' ? { class: 'ed-lead' } : {});
    if (old.tagName === 'UL' || old.tagName === 'OL') {
      next.append(
        ...Array.from(old.querySelectorAll('li')).flatMap((li) => [...li.childNodes, ' ']),
      );
    } else {
      next.append(...Array.from(old.childNodes));
    }
    if (kind === 'h') next.textContent = plain(next);
    if (!next.firstChild) next.append(el('br'));
    old.replaceWith(next);
    caret(next);
    commit();
    refresh();
  };
  blockSel?.addEventListener('change', () => {
    const v = blockSel.value;
    if (v === 'table') {
      const after = currentBlock() ?? root.lastElementChild;
      const t = table(['Kolom', 'Kolom'], [['Isi', 'Isi']]);
      if (after) after.after(t);
      else root.append(t);
      commit();
      refresh();
      return;
    }
    setKind(v as Kind);
  });
  bar?.querySelector('[data-quote]')?.addEventListener('click', () => {
    const b = currentBlock();
    setKind(kindOf(b) === 'q' ? 'p' : 'q');
  });

  // ---- Panel di bawah bilah alat: tautan, gambar, trip ----
  let saved: Range | null = null;
  const remember = () => {
    const sel = window.getSelection();
    saved = sel && sel.rangeCount && within(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
  };
  const restore = () => {
    root.focus();
    if (!saved) return;
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(saved);
  };
  const panels = Array.from(form.querySelectorAll<HTMLElement>('[data-panel]'));
  const openers = Array.from(form.querySelectorAll<HTMLElement>('[data-panel-open]'));
  const show = (name: string | null) => {
    for (const p of panels) p.hidden = p.dataset.panel !== name;
    for (const o of openers) o.setAttribute('aria-expanded', String(o.dataset.panelOpen === name));
  };
  for (const o of openers) {
    o.addEventListener('click', () => {
      const name = o.dataset.panelOpen ?? '';
      const open = panels.find((p) => p.dataset.panel === name);
      if (!open?.hidden) return show(null);
      remember();
      show(name);
      if (name === 'link') {
        const input = form.querySelector<HTMLInputElement>('#pf-link-url');
        const a = linkAt(saved);
        if (input) {
          input.value = a?.getAttribute('href') ?? '';
          input.focus();
        }
      }
    });
  }

  // Tautan.
  /** Tautan yang sedang disunting: seleksi di dalamnya, atau kursor di tengahnya (di ujung berarti menambah baru). */
  const linkAt = (range: Range | null) => {
    const start = range?.startContainer;
    const a = (start instanceof Element ? start : start?.parentElement)?.closest('a');
    if (!range || !a || !root.contains(a) || !a.contains(range.endContainer)) return null;
    if (!range.collapsed) return a;
    const before = document.createRange();
    before.selectNodeContents(a);
    before.setEnd(range.startContainer, range.startOffset);
    const at = before.toString().length;
    return at > 0 && at < (a.textContent?.length ?? 0) ? a : null;
  };
  const linkErr = form.querySelector<HTMLElement>('[data-link-err]');
  form.querySelector('[data-link-apply]')?.addEventListener('click', () => {
    const input = form.querySelector<HTMLInputElement>('#pf-link-url');
    const raw = input?.value.trim() ?? '';
    const href = safeHref(/^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(raw) ? `mailto:${raw}` : raw);
    if (!href) {
      if (linkErr) linkErr.hidden = false;
      input?.focus();
      return;
    }
    if (linkErr) linkErr.hidden = true;
    restore();
    const sel = window.getSelection();
    // Tautan yang sudah ada cukup diganti alamatnya, supaya tidak ada tautan di dalam tautan.
    const range = sel?.rangeCount ? sel.getRangeAt(0) : null;
    const linked = linkAt(range);
    if (linked) {
      linked.setAttribute('href', href);
    } else if (range?.collapsed) {
      const a = el('a', { href }, raw);
      // Kursor di ujung tautan lain: tautan baru ditaruh di luarnya, dipisah spasi.
      const node = range.startContainer;
      const edge = (node instanceof Element ? node : node.parentElement)?.closest('a');
      if (edge && root.contains(edge)) {
        const probe = document.createRange();
        probe.selectNodeContents(edge);
        probe.setEnd(node, range.startOffset);
        const atStart = probe.toString().length === 0;
        if (atStart) edge.before(a, ' ');
        else edge.after(' ', a);
      } else {
        range.insertNode(a);
      }
      caret(a);
    } else {
      legacy.execCommand('createLink', false, href);
    }
    commit();
    show(null);
  });
  // Enter di kolom alamat menerapkan tautan, bukan mengirim form post.
  form.querySelector('#pf-link-url')?.addEventListener('keydown', (ev) => {
    if ((ev as KeyboardEvent).key !== 'Enter') return;
    ev.preventDefault();
    form.querySelector<HTMLButtonElement>('[data-link-apply]')?.click();
  });
  form.querySelector('[data-link-remove]')?.addEventListener('click', () => {
    restore();
    legacy.execCommand('unlink');
    commit();
    show(null);
  });

  // Gambar dari Pustaka Media: jendela pilih foto (bisa unggah langsung, otomatis tersimpan di Pustaka Media).
  form.querySelector('[data-image-open]')?.addEventListener('click', async () => {
    remember();
    show(null);
    const r = await pickPhoto({ withAlt: true });
    if (!r) return;
    const fig = figure(r.photo.key, r.alt, '', mediaBase + r.photo.key);
    const after = within(saved?.startContainer ?? null) ? topBlock(saved!.startContainer) : null;
    (after ?? root.lastElementChild)?.after(fig);
    if (!root.contains(fig)) root.append(fig);
    commit();
  });
  // Mengganti foto yang sudah ada di isi: kursor di atas gambar memunculkan "Pilih foto" dan "Upload foto".
  root.addEventListener('click', async (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-swap]');
    const fig = btn?.closest<HTMLElement>('figure.ed-img');
    if (!btn || !fig) return;
    const r = await pickPhoto({
      withAlt: true,
      upload: btn.dataset.swap === 'upload',
      alt: fig.dataset.alt,
      confirmLabel: 'Ganti gambar',
    });
    if (!r) return;
    fig.dataset.foto = r.photo.key;
    fig.dataset.alt = r.alt;
    const img = fig.querySelector('img');
    img?.setAttribute('src', mediaBase + r.photo.key);
    img?.setAttribute('alt', r.alt);
    commit();
  });
  root.addEventListener('click', (ev) => {
    const x = (ev.target as HTMLElement).closest('.ed-x');
    if (!x) return;
    x.parentElement?.remove();
    if (!root.firstChild) root.append(el('p', {}, el('br')));
    commit();
  });

  // Isi yang ditempel menjadi teks biasa (tanpa gaya dari tempat lain); baris baru digabung.
  root.addEventListener('paste', (ev) => {
    ev.preventDefault();
    const text = ev.clipboardData?.getData('text/plain') ?? '';
    legacy.execCommand('insertText', false, text.replace(/\s*\r?\n\s*/g, ' '));
  });
  // Keterangan foto dan tabel: Enter tidak membuat baris baru.
  root.addEventListener('keydown', (ev) => {
    const t = ev.target as HTMLElement;
    if (ev.key === 'Enter' && (t.closest('figcaption') || t.closest('td,th'))) ev.preventDefault();
  });

  // ---- Trip terkait: kartu di bawah isi, menu pilih, dan kotak centang di panel samping ----
  const checks = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="trip"]'));
  const cards = form.querySelector<HTMLElement>('[data-trip-cards]');
  const menu = form.querySelector<HTMLElement>('[data-trip-menu]');
  const max = Number(form.dataset.maxTrips ?? 3);
  let replacing: string | null = null;
  const info = (c: HTMLInputElement) => ({
    id: c.value,
    title: c.dataset.title ?? '',
    detail: c.dataset.detail ?? '',
    seats: c.dataset.seats ?? '',
  });
  const icon = (): Node => {
    const src = form.querySelector<HTMLElement>('[data-trip-icon]');
    const copy = src?.cloneNode(true) as HTMLElement | undefined;
    if (copy) copy.hidden = false;
    return copy ?? document.createTextNode('');
  };
  const renderTrips = () => {
    const picked = checks.filter((c) => c.checked).map(info);
    if (cards) {
      cards.hidden = picked.length === 0;
      cards
        .querySelector('[data-trip-list]')
        ?.replaceChildren(
          ...picked.map((t) =>
            el(
              'div',
              { class: 'ed-trip' },
              el('span', { class: 'ti', 'aria-hidden': 'true' }, icon()),
              el(
                'div',
                { class: 'tx2' },
                el('b', {}, t.title),
                el('span', { class: 's' }, t.detail),
              ),
              ...(t.seats
                ? [
                    el(
                      'span',
                      { class: 'd-bg', 'data-tone': /^Sisa/.test(t.seats) ? 'warn' : 'bad' },
                      t.seats,
                    ),
                  ]
                : []),
              el(
                'button',
                { class: 'd-bt', 'data-tone': 'ghost', type: 'button', 'data-replace': t.id },
                'Ganti',
              ),
              el(
                'button',
                { class: 'd-bt', 'data-tone': 'ghost', type: 'button', 'data-drop': t.id },
                'Lepas',
              ),
            ),
          ),
        );
    }
    menu?.querySelectorAll<HTMLButtonElement>('[data-pick]').forEach((b) => {
      const on = checks.some((c) => c.value === b.dataset.pick && c.checked);
      b.setAttribute('aria-pressed', String(on));
      b.querySelector('.st')!.textContent = on ? 'Sudah ditautkan' : '';
    });
  };
  const setTrip = (id: string, on: boolean) => {
    const c = checks.find((x) => x.value === id);
    if (!c) return;
    c.checked = on;
    c.dispatchEvent(new Event('change', { bubbles: true }));
  };
  for (const c of checks) c.addEventListener('change', renderTrips);
  menu?.addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-pick]');
    const note = menu.querySelector<HTMLElement>('[data-trip-note]');
    if (!b) return;
    const id = b.dataset.pick ?? '';
    if (replacing && replacing !== id) setTrip(replacing, false);
    else if (
      !replacing &&
      checks.filter((c) => c.checked).length >= max &&
      !checks.find((c) => c.value === id)?.checked
    ) {
      if (note) note.hidden = false;
      return;
    }
    if (note) note.hidden = true;
    setTrip(id, true);
    replacing = null;
    show(null);
    cards?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
  cards?.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    const swap = t.closest<HTMLElement>('[data-replace]');
    const drop = t.closest<HTMLElement>('[data-drop]');
    if (drop) setTrip(drop.dataset.drop ?? '', false);
    if (swap) {
      replacing = swap.dataset.replace ?? null;
      show('trip');
      form.querySelector('[data-panel="trip"]')?.scrollIntoView({ block: 'nearest' });
    }
  });
  form.querySelector('[data-panel-open="trip"]')?.addEventListener('click', () => {
    replacing = null;
  });
  renderTrips();
  refresh();
}
