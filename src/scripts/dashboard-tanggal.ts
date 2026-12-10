// Kolom tanggal di dashboard selalu tampil dd/mm/yyyy. Peramban menampilkan <input type="date"> mengikuti bahasa
// sistemnya (mis. mm/dd/yyyy) dan itu tidak bisa diubah dari HTML, jadi tiap kolom dibungkus:
// - kolom teks bertopeng dd/mm/yyyy yang terlihat (tanpa `name`, tidak ikut terkirim),
// - kolom asli tetap ada, tersembunyi, dengan `id`, `name`, dan nilai ISO (yyyy-mm-dd) yang dikirim ke server dan
//   dibaca skrip lain (mis. pratinjau jadwal). Setiap perubahan dikabarkan lewat event `input` dan `change`,
// - tombol kalender membuka pemilih tanggal bawaan peramban dari kolom asli.
// Tanpa JavaScript kolom asli tetap berfungsi seperti biasa.

import { displayToIso, isoToDisplay, maskDisplay } from '../lib/date-input';

function enhance(source: HTMLInputElement) {
  if (source.dataset.tanggal === 'siap' || source.disabled) return;
  source.dataset.tanggal = 'siap';

  const wrap = document.createElement('span');
  wrap.className = 'd-date';
  const text = document.createElement('input');
  text.type = 'text';
  text.className = source.className;
  text.id = `${source.id}-tampil`;
  text.placeholder = 'dd/mm/yyyy';
  text.inputMode = 'numeric';
  text.maxLength = 10;
  text.autocomplete = 'off';
  text.required = source.required;
  text.readOnly = source.readOnly;
  text.value = isoToDisplay(source.value);
  const invalid = source.getAttribute('aria-invalid');
  if (invalid) text.setAttribute('aria-invalid', invalid);
  const describedBy = source.getAttribute('aria-describedby');
  if (describedBy) text.setAttribute('aria-describedby', describedBy);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'd-date-btn';
  button.setAttribute('aria-label', 'Pilih tanggal dari kalender');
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
    text.value = maskDisplay(text.value);
    if (text.value === '') {
      text.setCustomValidity('');
      publish('');
      return;
    }
    const iso = displayToIso(text.value);
    if (!iso) {
      text.setCustomValidity('Tulis tanggal yang benar dengan format dd/mm/yyyy.');
      publish('');
    } else if (outOfRange(iso)) {
      text.setCustomValidity(
        `Tanggal harus antara ${isoToDisplay(source.min) || 'awal'} dan ${isoToDisplay(source.max) || 'akhir'}.`,
      );
      publish('');
    } else {
      text.setCustomValidity('');
      publish(iso);
    }
  });

  // Pemilih kalender bawaan: tanggal yang dipilih mengisi kolom teks.
  source.addEventListener('change', (event) => {
    if (event.isTrusted === false && document.activeElement === text) return;
    text.value = isoToDisplay(source.value);
    text.setCustomValidity('');
  });
  button.addEventListener('click', () => {
    try {
      source.showPicker();
    } catch {
      text.focus();
    }
  });
}

for (const input of document.querySelectorAll<HTMLInputElement>('input[type="date"]'))
  enhance(input);
