// Panel kanan Tambah jadwal: pratinjau tanggal, ringkasan, dan daftar periksa. Hanya tampilan; tanggal yang benar-benar
// dibuat dan semua validasinya diputuskan server (features/schedules/admin.ts). Isian ditulis lewat textContent.
import { formatDateShort, formatRupiah } from '../lib/format';
import { onPage } from './on-page';

let form: HTMLFormElement | null = null;
const MAX = 53;
const WEEKDAY = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];

const value = (name: string) =>
  (form?.elements.namedItem(name) as HTMLInputElement | null)?.value ?? '';

function dates(first: string, weekly: boolean, until: string): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(first)) return [];
  if (!weekly) return [first];
  const out: string[] = [];
  const day = new Date(`${first}T00:00:00Z`);
  for (let i = 0; i < MAX; i++) {
    const iso = day.toISOString().slice(0, 10);
    if (until && iso > until) break;
    out.push(iso);
    if (!until) break;
    day.setUTCDate(day.getUTCDate() + 7);
  }
  return out;
}

function item(date: string, detail: string, seats: number): HTMLLIElement {
  const li = document.createElement('li');
  const text = document.createElement('span');
  const when = document.createElement('b');
  when.textContent = formatDateShort(date);
  const sub = document.createElement('small');
  sub.textContent = detail;
  text.append(when, sub);
  const tag = document.createElement('span');
  tag.className = 'd-bg';
  tag.dataset.tone = 'ok';
  tag.textContent = `Sisa ${seats} kursi`;
  li.append(text, tag);
  return li;
}

function render() {
  if (!form) return;
  const select = form.elements.namedItem('paket') as HTMLSelectElement;
  const option = select.value ? select.selectedOptions[0] : undefined;
  const base = Number(option?.dataset.price ?? 0);
  const own = Number(value('harga').replace(/\D/g, ''));
  const price = own || base;
  const seats = Math.max(0, Math.trunc(Number(value('kuota')) || 0));
  const weekly = value('jenis') === 'mingguan';
  const list = option ? dates(value('tanggal'), weekly, value('sampai')) : [];

  const meeting = form.querySelector<HTMLInputElement>('#titik');
  if (meeting) meeting.value = option?.dataset.meeting ?? '';
  const first = value('tanggal');
  const weekday = first ? WEEKDAY[new Date(`${first}T00:00:00Z`).getUTCDay()] : '';
  for (const el of form.querySelectorAll<HTMLElement>('[data-day]')) {
    el.toggleAttribute('data-on', el.dataset.day === weekday);
  }

  const preview = document.querySelector('[data-preview]');
  if (preview) {
    const detail = `${option?.dataset.duration ?? ''} · ${formatRupiah(price)} / orang`;
    const rows: HTMLLIElement[] = list.slice(0, 4).map((d) => item(d, detail, seats));
    if (list.length > 4 || list.length === 0) {
      const more = document.createElement('li');
      more.className = 'd-help';
      more.textContent = list.length
        ? `dan ${list.length - 4} tanggal lagi`
        : 'Pilih paket dan tanggal untuk melihat pratinjau.';
      rows.push(more);
    }
    preview.replaceChildren(...rows);
  }

  const put = (key: string, text: string) => {
    const el = document.querySelector(`[data-sum="${key}"]`);
    if (el) el.textContent = text;
  };
  const percent = Number(document.querySelector<HTMLElement>('[data-dp]')?.dataset.dp ?? 0);
  put('jadwal', String(list.length));
  put('kursi', String(list.length * seats));
  put('potensi', formatRupiah(list.length * seats * price));
  put(
    'dp',
    price ? `${percent}% (${formatRupiah(Math.round((price * percent) / 100))})` : `${percent}%`,
  );

  const check = (key: string, ok: boolean) =>
    document.querySelector(`[data-cek="${key}"]`)?.toggleAttribute('data-ok', ok);
  check('tanggal', list.length > 0);
  check('harga', seats > 0 && price > 0);
  check('titik', !!option?.dataset.meeting);

  const label = document.querySelector('[data-publish-label]');
  if (label) {
    label.textContent =
      value('status') === 'draft'
        ? 'Simpan jadwal'
        : list.length > 1
          ? `Terbitkan ${list.length} jadwal`
          : 'Terbitkan jadwal';
  }
}

onPage(() => {
  form = document.querySelector<HTMLFormElement>('#jadwal-baru');
  form?.addEventListener('input', render);
  form?.addEventListener('change', render);
  render();
});
