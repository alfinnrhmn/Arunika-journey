// Kenyamanan dashboard. Semua aksi tetap bekerja tanpa berkas ini (form HTML biasa); di sini hanya:
// - tombol alasan cepat yang mengisi kolom alasan penolakan (muncul hanya bila JS aktif),
// - konfirmasi sebelum menyetujui pembayaran,
// - mencegah kirim ganda (tombol dinonaktifkan setelah form dikirim).
// Dijalankan lewat onPage: dashboard berpindah halaman tanpa memuat ulang peramban (lihat on-page.ts).
import { onPage } from './on-page';

document.addEventListener('click', (event) => {
  const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-preset]');
  if (!button) return;
  const target = document.getElementById(button.getAttribute('aria-controls') ?? '');
  if (!(target instanceof HTMLTextAreaElement)) return;
  target.value = button.dataset.preset ?? '';
  for (const other of button.parentElement?.querySelectorAll('[aria-pressed]') ?? []) {
    other.setAttribute('aria-pressed', String(other === button));
  }
  target.focus();
});

// Halaman yang dipulihkan tombol "kembali" tidak boleh membawa tombol kirim yang masih nonaktif.
window.addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  for (const form of document.querySelectorAll<HTMLFormElement>('form[data-once]')) {
    for (const b of form.elements) {
      if (b instanceof HTMLButtonElement && b.type === 'submit') b.disabled = false;
    }
  }
});

onPage(() => {
  for (const box of document.querySelectorAll<HTMLElement>('[data-presets]')) box.hidden = false;
  for (const form of document.querySelectorAll<HTMLFormElement>('form[data-once]')) {
    form.addEventListener('submit', (event) => {
      const message = form.dataset.confirm;
      if (message && !window.confirm(message)) {
        event.preventDefault();
        return;
      }
      // Ditunda satu tick agar pengiriman form tidak terganggu penonaktifan tombol.
      setTimeout(() => {
        // `form.elements` juga memuat tombol di luar form yang menunjuknya lewat atribut `form`.
        for (const b of form.elements) {
          if (b instanceof HTMLButtonElement && b.type === 'submit') b.disabled = true;
        }
      }, 0);
    });
  }

  // Bukti pembayaran: "Lihat" membuka gambar di jendela pop-up halaman ini. Tanpa JavaScript tautannya tetap membuka
  // berkas di tab baru. Gambar baru dimuat saat jendela dibuka; klik di luar kotak atau Esc menutupnya.
  for (const opener of document.querySelectorAll<HTMLElement>('[data-proof-open]')) {
    const dialog = document.getElementById(opener.dataset.proofOpen ?? '');
    if (!(dialog instanceof HTMLDialogElement)) continue;
    opener.addEventListener('click', (event) => {
      event.preventDefault();
      const image = dialog.querySelector<HTMLImageElement>('img[data-src]');
      if (image && !image.getAttribute('src')) image.src = image.dataset.src ?? '';
      dialog.showModal();
    });
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.querySelector('[data-dialog-close]')?.addEventListener('click', () => dialog.close());
  }

  // Filter daftar (pilihan bulan dan trip): terapkan begitu berubah. Tombol "Terapkan" tetap ada untuk tanpa JS.
  for (const form of document.querySelectorAll<HTMLFormElement>('form[data-autosubmit]')) {
    form.addEventListener('change', (event) => {
      const el = event.target as HTMLElement;
      if (
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLInputElement && el.type === 'month')
      ) {
        form.requestSubmit();
      }
    });
  }

  // Pustaka Media: berkas yang diseret ke kotak unggah mengisi pilihan berkasnya (diunggah lewat tombol).
  const drop = document.querySelector<HTMLElement>('.m-drop');
  const dropInput = drop?.querySelector<HTMLInputElement>('input[type=file]');
  if (drop && dropInput) {
    for (const type of ['dragenter', 'dragover'] as const) {
      drop.addEventListener(type, (e) => {
        e.preventDefault();
        drop.setAttribute('data-over', '');
      });
    }
    drop.addEventListener('dragleave', () => drop.removeAttribute('data-over'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.removeAttribute('data-over');
      const file = e.dataTransfer?.files[0];
      if (!file) return;
      const files = new DataTransfer();
      files.items.add(file);
      dropInput.files = files.files;
    });
  }

  // Pustaka Media: salin alamat berkas (alamat penuh) ke papan klip.
  document
    .querySelector<HTMLButtonElement>('[data-copy-link]')
    ?.addEventListener('click', async (e) => {
      const button = e.currentTarget as HTMLButtonElement;
      const label = button.textContent ?? '';
      try {
        await navigator.clipboard.writeText(
          new URL(button.dataset.copyLink ?? '', location.origin).href,
        );
        button.textContent = 'Tersalin';
      } catch {
        button.textContent = 'Gagal menyalin';
      }
      setTimeout(() => (button.textContent = label), 1800);
    });

  // Detail reservasi: salin kontak pemesan (email dan telepon) ke papan klip. Hanya ada bila JS aktif.
  for (const el of document.querySelectorAll<HTMLElement>('[data-js-only]')) el.hidden = false;
  document
    .querySelector<HTMLButtonElement>('[data-copy-contact]')
    ?.addEventListener('click', async (e) => {
      const button = e.currentTarget as HTMLButtonElement;
      const lines = Array.from(document.querySelectorAll('[data-contact] [data-copy]')).map((n) =>
        (n.textContent ?? '').trim(),
      );
      const label = button.textContent ?? '';
      try {
        await navigator.clipboard.writeText(lines.join('\n'));
        button.textContent = 'Tersalin';
      } catch {
        button.textContent = 'Gagal menyalin';
      }
      setTimeout(() => (button.textContent = label), 1800);
    });
});
