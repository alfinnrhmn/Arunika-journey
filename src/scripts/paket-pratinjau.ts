// Panel kanan Tambah paket: pratinjau kartu dan daftar periksa sebelum terbit. Hanya tampilan; syarat terbit
// diputuskan server (features/trips/admin.ts). Isian pengguna ditulis lewat textContent.
import { formatDuration, formatRupiah } from '../lib/format';
import { onPage } from './on-page';

let form: HTMLFormElement | null = null;
const value = (name: string) =>
  ((form?.elements.namedItem(name) as HTMLInputElement | null)?.value ?? '').trim();

function render() {
  if (!form) return;
  const open = value('jenis') !== 'private';
  const price = Number(value('harga').replace(/\D/g, ''));
  const destination = form.elements.namedItem('destinasi') as HTMLSelectElement;
  const days = Number(value('hari'));
  const duration = days > 0 ? formatDuration(days, Number(value('malam'))) : '';

  const put = (key: string, text: string) => {
    const el = document.querySelector(`[data-card="${key}"]`);
    if (el) el.textContent = text;
  };
  put('jenis', open ? 'Open Trip' : 'Private Trip');
  put('judul', value('judul') || 'Nama paket');
  put(
    'durasi',
    [duration, destination.value ? destination.selectedOptions[0]?.text.trim() : '']
      .filter(Boolean)
      .join(' · '),
  );
  put(
    'harga',
    !open ? 'Via proposal' : price ? `${formatRupiah(price)} / orang` : 'Harga belum diisi',
  );

  const check = (key: string, ok: boolean) =>
    document.querySelector(`[data-cek="${key}"]`)?.toggleAttribute('data-ok', ok);
  check('nama', !!value('judul'));
  check('isi', !!destination.value && !!value('ringkasan'));
  check('harga', !open || price > 0);
  check(
    'itinerary',
    Array.from(form.querySelectorAll<HTMLInputElement>('[name="r_judul"]')).some((i) =>
      i.value.trim(),
    ),
  );
  check('titik', !open || !!value('titik'));
}

onPage(() => {
  form = document.querySelector<HTMLFormElement>('#paket-form');
  form?.addEventListener('input', render);
  form?.addEventListener('change', render);
  render();
});
