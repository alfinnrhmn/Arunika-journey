// Tombol mata di setiap kolom kata sandi dashboard: menekannya menampilkan atau menyembunyikan isian, supaya salah
// ketik terlihat sebelum dikirim. Kolom dibungkus `.d-pw` dan tombolnya ditaruh di dalam kotak, di kanan. Tanpa
// JavaScript kolom tetap kolom sandi biasa. Kolom tetap bertipe password sampai tombol ditekan, dan kembali ke
// password saat formulirnya dikirim, sehingga sandi tidak tertinggal terlihat di halaman yang dipulihkan peramban.

import { onPage } from './on-page';

const EYE =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.4 10.4 0 0 1 12 19C5 19 2 12 2 12a18 18 0 0 1 4.06-5.06"/><path d="M9.9 4.24A9.8 9.8 0 0 1 12 4c7 0 10 8 10 8a18 18 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><path d="m2 2 20 20"/></svg>';

function enhance(input: HTMLInputElement) {
  if (input.dataset.sandi === 'siap' || input.disabled) return;
  input.dataset.sandi = 'siap';

  const hadFocus = document.activeElement === input;
  const wrap = document.createElement('span');
  wrap.className = 'd-pw';
  input.before(wrap);
  wrap.append(input);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'd-pw-t';
  button.setAttribute('aria-pressed', 'false');
  button.setAttribute('aria-label', 'Tampilkan kata sandi');
  button.title = 'Tampilkan kata sandi';
  button.innerHTML = EYE;
  wrap.append(button);

  const show = (visible: boolean) => {
    input.type = visible ? 'text' : 'password';
    // Saat terlihat, hindari koreksi ejaan dan kapitalisasi otomatis pada sandi.
    input.spellcheck = false;
    button.setAttribute('aria-pressed', String(visible));
    const label = visible ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.innerHTML = visible ? EYE_OFF : EYE;
  };

  button.addEventListener('click', () => {
    const start = input.selectionStart;
    const end = input.selectionEnd;
    show(input.type === 'password');
    input.focus();
    if (start !== null && end !== null) input.setSelectionRange(start, end);
  });
  input.form?.addEventListener('submit', () => show(false));

  // Memindahkan kolom ke pembungkus melepas fokusnya (mis. kolom sandi yang autofocus di layar Masuk).
  if (hadFocus) input.focus();
}

onPage(() => {
  document.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach(enhance);
});
