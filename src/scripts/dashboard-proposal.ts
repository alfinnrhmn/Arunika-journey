// Penyusun proposal: tombol Tambah dan Hapus untuk hari, kegiatan, rincian harga, dan penginapan. Tanpa berkas ini
// form tetap bekerja (selalu ada baris kosong ekstra; baris yang seluruh kolomnya kosong tidak disimpan), jadi
// semua tombol di sini tersembunyi sampai skrip jalan (atribut data-js-only ditampilkan dashboard.ts).
//
// Server membaca baris berdasarkan indeks di nama kolom (hari[0][kegiatan][1][jam], harga[2][jumlah], ...) dan
// mengurutkannya, jadi celah indeks tidak merusak. Meski begitu setiap perubahan menomori ulang nama, id, dan
// label supaya nomor di layar ("Hari 2", "Keterangan rincian 3") dan pembaca layar tetap benar.

import { onPage } from './on-page';

type Kind = 'day' | 'item' | 'line' | 'stay';

const SELECTOR: Record<Kind, string> = {
  day: '[data-row="day"]',
  item: '[data-row="item"]',
  line: '[data-row="line"]',
  stay: '[data-row="stay"]',
};

let form: HTMLFormElement | null = null;

/** Mengganti angka ke-k pada name/id/for ("hari[0][kegiatan][1][jam]", "h-0-k-1-jam") dengan nums[k]. */
function renumber(root: Element, nums: number[]) {
  const swap = (value: string) => {
    let k = 0;
    return value.replace(/\d+/g, (m) => (k < nums.length ? String(nums[k++]) : m));
  };
  for (const el of [root, ...root.querySelectorAll('[name], [id], [for]')]) {
    for (const attr of ['name', 'id', 'for']) {
      const v = el.getAttribute(attr);
      if (v !== null && /\d/.test(v)) el.setAttribute(attr, swap(v));
    }
  }
}

function rows(container: Element, kind: Kind): HTMLElement[] {
  // Hanya anak langsung kelompok ini; kegiatan di dalam hari tidak ikut terhitung sebagai baris hari.
  return [...container.querySelectorAll<HTMLElement>(SELECTOR[kind])].filter(
    (el) => el.closest('[data-rows]') === container,
  );
}

function sync() {
  if (!form) return;
  for (const days of form.querySelectorAll<HTMLElement>('[data-rows="day"]')) {
    rows(days, 'day').forEach((day, d) => {
      renumber(day, [d]);
      const n = day.querySelector('summary .n');
      if (n) n.textContent = `Hari ${d + 1}`;
      const items = day.querySelector<HTMLElement>('[data-rows="item"]');
      if (items) {
        rows(items, 'item').forEach((item, j) => {
          renumber(item, [d, j]);
          const del = item.querySelector('[data-remove="item"]');
          del?.setAttribute('aria-label', `Hapus kegiatan ${j + 1}`);
          for (const label of item.querySelectorAll('label')) {
            label.textContent = (label.textContent ?? '').replace(/\d+$/, String(j + 1));
          }
        });
      }
    });
  }
  for (const [kind, prefix] of [
    ['line', 'Hapus rincian harga'],
    ['stay', ''],
  ] as const) {
    for (const box of form.querySelectorAll<HTMLElement>(`[data-rows="${kind}"]`)) {
      rows(box, kind).forEach((row, i) => {
        renumber(row, [i]);
        if (kind === 'line') {
          row
            .querySelector('[data-remove="line"]')
            ?.setAttribute('aria-label', `${prefix} ${i + 1}`);
          for (const label of row.querySelectorAll('label')) {
            label.textContent = (label.textContent ?? '').replace(/\d+$/, String(i + 1));
          }
        } else {
          const n = row.querySelector('[data-n]');
          if (n) n.textContent = String(i + 1);
        }
      });
    }
  }
  // Tombol Tambah dimatikan saat batas tercapai (server juga menolak lebih dari batas).
  for (const add of form.querySelectorAll<HTMLButtonElement>('[data-add]')) {
    const scope = add.closest('.p-day-b') ?? add.closest('section') ?? form;
    const kind = add.dataset.add as Kind;
    const box = scope.querySelector<HTMLElement>(`[data-rows="${kind}"]`);
    if (!box) continue;
    add.disabled = rows(box, kind).length >= Number(box.dataset.max ?? 99);
  }
}

function template(kind: Kind): HTMLElement | null {
  const tpl = form?.querySelector<HTMLTemplateElement>(`template[data-tpl="${kind}"]`);
  const node = tpl?.content.firstElementChild?.cloneNode(true);
  return node instanceof HTMLElement ? node : null;
}

function reveal(root: Element) {
  for (const el of root.querySelectorAll<HTMLElement>('[data-js-only]')) el.hidden = false;
}

function addRow(button: HTMLElement, kind: Kind) {
  const scope = button.closest('.p-day-b') ?? button.closest('section') ?? form;
  const box = scope?.querySelector<HTMLElement>(`[data-rows="${kind}"]`);
  if (!box || rows(box, kind).length >= Number(box.dataset.max ?? 99)) return;
  const row = template(kind);
  if (!row) return;
  reveal(row);
  box.append(row);
  if (kind === 'day') {
    // Hari baru langsung punya tiga baris kegiatan kosong, sama dengan hari bawaan.
    const items = row.querySelector<HTMLElement>('[data-rows="item"]');
    for (let i = 0; i < 3 && items; i++) {
      const item = template('item');
      if (item) {
        reveal(item);
        items.append(item);
      }
    }
  }
  sync();
  row.querySelector<HTMLInputElement>('input:not([type="hidden"])')?.focus();
}

function removeRow(button: HTMLElement, kind: Kind) {
  const row = button.closest<HTMLElement>(SELECTOR[kind]);
  if (!row) return;
  const next = (row.nextElementSibling ?? row.previousElementSibling) as HTMLElement | null;
  row.remove();
  sync();
  // Fokus tidak boleh hilang ke <body>: pindah ke baris tetangga, atau ke tombol Tambah kelompok ini.
  const target =
    next?.querySelector<HTMLElement>('input, button:not([hidden])') ??
    form?.querySelector<HTMLElement>(`[data-add="${kind}"]:not([hidden])`);
  target?.focus();
}

onPage(() => {
  form = document.querySelector<HTMLFormElement>('form.p-form');
  form?.addEventListener('click', (event) => {
    const el = event.target instanceof Element ? event.target : null;
    const add = el?.closest<HTMLElement>('[data-add]');
    if (add) {
      event.preventDefault();
      addRow(add, add.dataset.add as Kind);
      return;
    }
    const del = el?.closest<HTMLElement>('[data-remove]');
    if (del) {
      event.preventDefault();
      removeRow(del, del.dataset.remove as Kind);
    }
  });

  // Judul hari di ringkasan (<summary>) mengikuti isian.
  form?.addEventListener('input', (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.matches('[data-day-title]')) return;
    const t = input.closest('[data-row="day"]')?.querySelector<HTMLElement>('summary .t');
    if (t) t.textContent = input.value.trim() || (t.dataset.placeholder ?? '');
  });

  // Tombol di dalam baris template yang disalin tetap tersembunyi sampai dibuka; baris awal ditampilkan dashboard.ts.
  sync();
});
