// Kotak cari dashboard (tombol "Cari" di bilah atas, pintasan Ctrl/Cmd+K atau "/"). Jendela <dialog> berisi kolom
// ketik dan hasil berkelompok: pintasan halaman (disaring di peramban dari menu yang boleh dilihat peran ini) dan data
// dari GET /dashboard/cari (reservasi, request, paket, destinasi, post; izin diperiksa server). Tombol panah memilih,
// Enter membuka, Esc menutup. Hasil dibuat dengan textContent (tanpa HTML dari data) dan tautannya hanya jalur
// /dashboard. Kotak dan hasil dikosongkan saat ditutup supaya data pelanggan tidak tertinggal di layar.
import { onPage } from './on-page';

interface Item {
  title: string;
  sub: string;
  href: string;
}
interface Group {
  key: string;
  label: string;
  all?: string;
  items: Item[];
}
interface Page {
  title: string;
  group: string;
  href: string;
}

const MIN = 2;
const DEBOUNCE_MS = 200;

const safe = (href: string) => /^\/dashboard(?:[/?#]|$)/.test(href);

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...kids: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...kids);
  return node;
}

function openSearch() {
  const dialog = document.getElementById('d-cari');
  if (!(dialog instanceof HTMLDialogElement)) return;
  if (!dialog.open) dialog.showModal();
  const input = dialog.querySelector<HTMLInputElement>('[data-cari-q]');
  input?.focus();
  input?.select();
  input?.dispatchEvent(new Event('cari:buka'));
}

// Sekali saja (pendengar di document): elemen halaman diganti tiap pindah halaman, jadi dicari saat peristiwa terjadi.
document.addEventListener('click', (ev) => {
  if ((ev.target as HTMLElement).closest('[data-cari-buka]')) openSearch();
});
document.addEventListener('keydown', (ev) => {
  const t = ev.target as HTMLElement | null;
  const typing = !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  const dialog = document.getElementById('d-cari');
  const isOpen = dialog instanceof HTMLDialogElement && dialog.open;
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
    ev.preventDefault();
    if (!isOpen) openSearch();
  } else if (ev.key === '/' && !typing && !isOpen && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    ev.preventDefault();
    openSearch();
  }
});

onPage(() => {
  const dialog = document.getElementById('d-cari');
  if (!(dialog instanceof HTMLDialogElement)) return;
  const input = dialog.querySelector<HTMLInputElement>('[data-cari-q]')!;
  const box = dialog.querySelector<HTMLElement>('[data-cari-hasil]')!;
  const status = dialog.querySelector<HTMLElement>('[data-cari-status]')!;
  let pages: Page[] = [];
  try {
    pages = JSON.parse(dialog.dataset.pages ?? '[]') as Page[];
  } catch {
    pages = [];
  }

  let options: HTMLAnchorElement[] = [];
  let active = -1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let seq = 0;

  const setActive = (i: number) => {
    active = options.length ? (i + options.length) % options.length : -1;
    options.forEach((o, n) => {
      o.classList.toggle('on', n === active);
      o.setAttribute('aria-selected', String(n === active));
    });
    const cur = options[active];
    if (cur) {
      input.setAttribute('aria-activedescendant', cur.id);
      cur.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  };

  const render = (groups: Group[]) => {
    box.replaceChildren();
    options = [];
    for (const g of groups) {
      const head = el('div', { class: 'gh' }, el('span', {}, g.label));
      if (g.all && safe(g.all)) head.append(el('a', { class: 'ac', href: g.all }, 'Lihat semua'));
      const sec = el('div', { class: 'gr', role: 'group', 'aria-label': g.label }, head);
      for (const it of g.items) {
        if (!safe(it.href)) continue;
        const a = el(
          'a',
          {
            class: 'it',
            href: it.href,
            role: 'option',
            id: `d-cari-o-${options.length}`,
            'aria-selected': 'false',
          },
          el('b', {}, it.title),
          ...(it.sub ? [el('small', {}, it.sub)] : []),
        );
        options.push(a);
        sec.append(a);
      }
      box.append(sec);
    }
    setActive(options.length ? 0 : -1);
  };

  const pageGroup = (q: string): Group | null => {
    const needle = q.toLowerCase();
    const list = pages.filter(
      (p) =>
        !needle || p.title.toLowerCase().includes(needle) || p.group.toLowerCase().includes(needle),
    );
    return list.length
      ? {
          key: 'halaman',
          label: 'Halaman',
          items: list.map((p) => ({ title: p.title, sub: p.group, href: p.href })),
        }
      : null;
  };

  const run = async () => {
    const q = input.value.replace(/\s+/g, ' ').trim();
    controller?.abort();
    const mine = ++seq;
    const local = pageGroup(q);
    if (q.length < MIN) {
      render(local ? [local] : []);
      status.textContent = q
        ? `Ketik minimal ${MIN} huruf untuk mencari data.`
        : 'Pintasan halaman';
      return;
    }
    render(local ? [local] : []);
    status.textContent = 'Mencari…';
    controller = new AbortController();
    try {
      const res = await fetch(`/dashboard/cari?q=${encodeURIComponent(q)}`, {
        credentials: 'same-origin',
        signal: controller.signal,
        headers: { accept: 'application/json' },
      });
      const data = (await res.json()) as { groups?: Group[] };
      if (mine !== seq) return;
      const groups = [...(local ? [local] : []), ...(data.groups ?? [])];
      render(groups);
      status.textContent = groups.length ? '' : `Tidak ada hasil untuk “${q}”.`;
    } catch (e) {
      if ((e as Error).name === 'AbortError' || mine !== seq) return;
      status.textContent =
        'Pencarian gagal. Muat ulang halaman bila sesi Anda berakhir, lalu coba lagi.';
    }
  };

  // Dibuka: tampilkan pintasan halaman (atau hasil kata yang tersisa) tanpa menunggu jeda ketik.
  input.addEventListener('cari:buka', () => void run());
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => void run(), DEBOUNCE_MS);
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      setActive(active + 1);
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      setActive(active - 1);
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      options[active]?.click();
    }
  });
  box.addEventListener('mousemove', (ev) => {
    const a = (ev.target as HTMLElement).closest<HTMLAnchorElement>('a.it');
    const i = a ? options.indexOf(a) : -1;
    if (i >= 0 && i !== active) setActive(i);
  });
  // Memilih hasil (atau "Lihat semua") menutup jendela; ClientRouter yang memindahkan halaman.
  box.addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).closest('a')) dialog.close();
  });
  dialog.addEventListener('click', (ev) => {
    if (ev.target === dialog) dialog.close();
  });
  dialog.querySelector('[data-dialog-close]')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    clearTimeout(timer);
    controller?.abort();
    seq++;
    input.value = '';
    box.replaceChildren();
    options = [];
    status.textContent = '';
  });
});
