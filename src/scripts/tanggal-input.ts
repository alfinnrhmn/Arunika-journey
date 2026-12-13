// Kolom tanggal selalu tampil dd/mm/yyyy (dashboard dan formulir publik). Peramban menampilkan <input type="date">
// mengikuti bahasa sistemnya (mis. mm/dd/yyyy) dan itu tidak bisa diubah dari HTML, jadi tiap kolom dibungkus.
// Jenis yang ditangani: date (dd/mm/yyyy), datetime-local (dd/mm/yyyy hh:mm, jam 24), month (mm/yyyy).
// - kolom teks bertopeng yang terlihat (tanpa `name`, tidak ikut terkirim),
// - kolom asli tetap ada, tersembunyi, dengan `id`, `name`, dan nilai ISO (yyyy-mm-dd) yang dikirim ke server dan
//   dibaca skrip lain (mis. pratinjau jadwal). Setiap perubahan dikabarkan lewat event `input` dan `change`,
// - tombol kalender membuka pemilih tanggal bawaan peramban dari kolom asli.
// Tanpa JavaScript kolom asli tetap berfungsi seperti biasa.

import { DATE_FIELDS, type DateFieldKind } from '../lib/date-input';
import { onPage } from './on-page';

const KINDS = Object.keys(DATE_FIELDS) as DateFieldKind[];

function enhance(source: HTMLInputElement) {
  if (source.dataset.tanggal === 'siap' || source.disabled) return;
  const kind = source.type as DateFieldKind;
  const field = DATE_FIELDS[kind];
  if (!field) return;
  source.dataset.tanggal = 'siap';

  const wrap = document.createElement('span');
  wrap.className = 'd-date';
  const text = document.createElement('input');
  text.type = 'text';
  text.className = source.className;
  text.id = `${source.id}-tampil`;
  text.placeholder = field.placeholder;
  text.inputMode = 'numeric';
  text.maxLength = field.maxLength;
  text.autocomplete = 'off';
  text.required = source.required;
  text.readOnly = source.readOnly;
  text.value = field.toDisplay(source.value);
  const invalid = source.getAttribute('aria-invalid');
  if (invalid) text.setAttribute('aria-invalid', invalid);
  const describedBy = source.getAttribute('aria-describedby');
  if (describedBy) text.setAttribute('aria-describedby', describedBy);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'd-date-btn';
  button.setAttribute(
    'aria-label',
    kind === 'month' ? 'Pilih bulan dari kalender' : 'Pilih tanggal dari kalender',
  );
  button.innerHTML =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>';
  button.disabled = source.readOnly;

  // Kolom asli disembunyikan dari tampilan dan urutan Tab, tetapi tetap di dalam form.
  source.required = false;
  source.tabIndex = -1;
  source.setAttribute('aria-hidden', 'true');
  source.classList.add('d-date-src');

  source.parentNode?.insertBefore(wrap, source);
  wrap.append(text, button, source);
  for (const label of document.querySelectorAll<HTMLLabelElement>(`label[for="${source.id}"]`)) {
    label.htmlFor = text.id;
  }

  const outOfRange = (iso: string) =>
    (source.min !== '' && iso < source.min) || (source.max !== '' && iso > source.max);

  const publish = (iso: string) => {
    if (source.value === iso) return;
    source.value = iso;
    source.dispatchEvent(new Event('input', { bubbles: true }));
    source.dispatchEvent(new Event('change', { bubbles: true }));
  };

  text.addEventListener('input', () => {
    text.value = field.mask(text.value);
    if (text.value === '') {
      text.setCustomValidity('');
      publish('');
      return;
    }
    const iso = field.toIso(text.value);
    if (!iso) {
      text.setCustomValidity(`Tulis dengan format ${field.example}.`);
      publish('');
    } else if (outOfRange(iso)) {
      text.setCustomValidity(
        `Harus antara ${field.toDisplay(source.min) || 'awal'} dan ${field.toDisplay(source.max) || 'akhir'}.`,
      );
      publish('');
    } else {
      text.setCustomValidity('');
      publish(iso);
    }
  });

  // Kolom asli dikosongkan bila teksnya salah, sedangkan server membaca kosong sebagai "pakai bawaan". Jadi form
  // ditahan di sini, termasuk form ber-`novalidate` yang tidak diperiksa browser.
  source.form?.addEventListener(
    'submit',
    (event) => {
      if (!text.isConnected || !text.validity.customError) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      text.reportValidity();
      text.focus();
    },
    true,
  );

  // Pemilih kalender bawaan: tanggal yang dipilih mengisi kolom teks.
  source.addEventListener('change', (event) => {
    if (event.isTrusted === false && document.activeElement === text) return;
    text.value = field.toDisplay(source.value);
    text.setCustomValidity('');
  });
  // Pindah fokus (mis. dari pesan galat formulir) ke kolom yang terlihat, bukan kolom asli yang tersembunyi.
  let picking = false;
  source.addEventListener('focus', () => {
    if (!picking) text.focus();
  });
  // Formulir yang menandai galat pada kolom asli (aria-invalid, aria-describedby) ikut tampil di kolom yang terlihat.
  new MutationObserver(() => {
    for (const attr of ['aria-invalid', 'aria-describedby']) {
      const v = source.getAttribute(attr);
      if (v === null) text.removeAttribute(attr);
      else text.setAttribute(attr, v);
    }
  }).observe(source, { attributes: true, attributeFilter: ['aria-invalid', 'aria-describedby'] });
  button.addEventListener('click', () => {
    picking = true;
    setTimeout(() => (picking = false), 500);
    try {
      source.showPicker();
    } catch {
      text.focus();
    }
  });
}

onPage(() => {
  const selector = KINDS.map((k) => `input[type="${k}"]`).join(',');
  for (const input of document.querySelectorAll<HTMLInputElement>(selector)) enhance(input);
});
