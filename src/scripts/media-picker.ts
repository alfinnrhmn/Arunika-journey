// Jendela pilih foto (pop-up) untuk form Post: menampilkan foto di Pustaka Media dan membiarkan staf mengunggah foto
// baru langsung dari jendela itu. Unggahan lewat POST /dashboard/media/unggah sehingga otomatis tercatat di Pustaka
// Media (tidak perlu unggah dua kali). Markup ada di PostForm.astro (`#pf-picker`); modul ini hanya mengaturnya.
//
// `pickPhoto({ withAlt })`:
//  - withAlt=false (gambar sampul): foto yang diklik langsung dipilih.
//  - withAlt=true (gambar di isi): foto ditandai, teks alternatif diisi/diubah, lalu "Sisipkan" memilihnya.
// Hasilnya `null` bila jendela ditutup tanpa memilih.
export interface PickedPhoto {
  id: string;
  key: string;
  alt: string;
  src: string;
}

export interface PickOptions {
  withAlt: boolean;
  /** Langsung membuka pemilih berkas (tombol "Upload foto"). */
  upload?: boolean;
  /** Teks alternatif awal (mis. saat mengganti foto yang sudah ada di isi). */
  alt?: string;
  /** Teks tombol konfirmasi (hanya bila withAlt). */
  confirmLabel?: string;
}

export interface PickResult {
  photo: PickedPhoto;
  alt: string;
}

const MAX_BYTES = 5 * 1024 * 1024;

let busy: ((r: PickResult | null) => void) | null = null;

export function pickPhoto(opts: PickOptions): Promise<PickResult | null> {
  const dialog = document.getElementById('pf-picker');
  if (!(dialog instanceof HTMLDialogElement)) return Promise.resolve(null);
  const q = <T extends HTMLElement>(sel: string) => dialog.querySelector<T>(sel)!;
  const grid = q<HTMLElement>('[data-picker-grid]');
  const file = q<HTMLInputElement>('[data-picker-file]');
  const alt = q<HTMLInputElement>('[data-picker-alt]');
  const ok = q<HTMLButtonElement>('[data-picker-ok]');
  const msg = q<HTMLElement>('[data-picker-msg]');
  const empty = q<HTMLElement>('[data-picker-empty]');
  const foot = q<HTMLElement>('[data-picker-foot]');
  const altLabel = q<HTMLElement>('[data-picker-alt-label]');

  // Jendela yang masih terbuka dari pemanggilan sebelumnya ditutup dulu tanpa hasil.
  busy?.(null);

  return new Promise((resolve) => {
    let selected: PickedPhoto | null = null;
    const ac = new AbortController();
    const { signal } = ac;
    let done = false;
    const finish = (r: PickResult | null) => {
      if (done) return;
      done = true;
      ac.abort();
      busy = null;
      if (dialog.open) dialog.close();
      resolve(r);
    };
    busy = finish;

    const say = (text: string, tone: 'ok' | 'bad' | '' = '') => {
      msg.textContent = text;
      msg.dataset.tone = tone;
    };
    const refresh = () => {
      ok.disabled = !selected || !alt.value.trim();
      for (const b of grid.querySelectorAll<HTMLElement>('[data-photo]')) {
        b.setAttribute('aria-pressed', String(b.dataset.id === selected?.id));
      }
      empty.hidden = grid.querySelector('[data-photo]') !== null;
    };
    const read = (b: HTMLElement): PickedPhoto => ({
      id: b.dataset.id ?? '',
      key: b.dataset.key ?? '',
      alt: b.dataset.alt ?? '',
      src: b.querySelector('img')?.getAttribute('src') ?? '',
    });
    const choose = (photo: PickedPhoto) => {
      if (!opts.withAlt) return finish({ photo, alt: photo.alt });
      // Teks alternatif milik foto lain tidak boleh terbawa ke foto yang tidak punya.
      const stale = selected ? selected.id !== photo.id : alt.value === (opts.alt ?? '');
      selected = photo;
      if (photo.alt) alt.value = photo.alt;
      else if (stale) alt.value = '';
      refresh();
      if (!alt.value.trim()) alt.focus();
    };

    foot.hidden = !opts.withAlt;
    altLabel.textContent = opts.withAlt
      ? 'Teks alternatif'
      : 'Teks alternatif foto baru (disarankan)';
    ok.textContent = opts.confirmLabel ?? 'Sisipkan gambar';
    alt.value = opts.alt ?? '';
    say('');
    refresh();

    grid.addEventListener(
      'click',
      (ev) => {
        const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-photo]');
        if (b) choose(read(b));
      },
      { signal },
    );
    alt.addEventListener('input', refresh, { signal });
    alt.addEventListener(
      'keydown',
      (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          if (!ok.disabled) ok.click();
        }
      },
      { signal },
    );
    ok.addEventListener(
      'click',
      () => {
        if (selected && alt.value.trim()) finish({ photo: selected, alt: alt.value.trim() });
      },
      { signal },
    );
    q('[data-picker-upload]').addEventListener('click', () => file.click(), { signal });
    for (const x of dialog.querySelectorAll('[data-dialog-close]')) {
      x.addEventListener('click', () => finish(null), { signal });
    }
    dialog.addEventListener('cancel', () => finish(null), { signal });
    dialog.addEventListener('close', () => finish(null), { signal });
    dialog.addEventListener(
      'click',
      (ev) => {
        if (ev.target === dialog) finish(null);
      },
      { signal },
    );

    file.addEventListener(
      'change',
      async () => {
        const f = file.files?.[0];
        file.value = '';
        if (!f) return;
        if (!/^image\/(jpeg|png|webp)$/.test(f.type)) {
          return say('Berkas harus foto JPG, PNG, atau WebP.', 'bad');
        }
        if (f.size > MAX_BYTES) {
          return say('Ukuran foto maksimal 5 MB. Kecilkan dulu, lalu unggah lagi.', 'bad');
        }
        say('Mengunggah foto…');
        dialog.setAttribute('aria-busy', 'true');
        try {
          const body = new FormData();
          body.set('berkas', f);
          body.set('alt', alt.value.trim());
          const res = await fetch('/dashboard/media/unggah', {
            method: 'POST',
            body,
            credentials: 'same-origin',
          });
          const data = (await res.json().catch(() => null)) as {
            ok: boolean;
            message?: string;
            item?: { id: string; key: string; alt: string; src: string };
          } | null;
          if (!res.ok || !data?.ok || !data.item) {
            return say(
              data?.message ?? 'Unggahan gagal. Muat ulang halaman bila sesi Anda berakhir.',
              'bad',
            );
          }
          const photo: PickedPhoto = { ...data.item };
          grid.prepend(photoButton(photo));
          say('Foto tersimpan di Pustaka Media.', 'ok');
          // Unggahan baru langsung dipilih; teks alternatif yang masih kosong harus diisi dulu.
          if (opts.withAlt && !photo.alt) {
            selected = photo;
            refresh();
            alt.focus();
            say('Foto tersimpan di Pustaka Media. Isi teks alternatif, lalu sisipkan.', 'ok');
            return;
          }
          choose(photo);
        } catch {
          say('Unggahan gagal. Periksa koneksi, lalu coba lagi.', 'bad');
        } finally {
          dialog.removeAttribute('aria-busy');
        }
      },
      { signal },
    );

    dialog.showModal();
    if (opts.upload) file.click();
  });
}

function photoButton(p: PickedPhoto): HTMLElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'pf-photo';
  b.dataset.photo = '';
  b.dataset.id = p.id;
  b.dataset.key = p.key;
  b.dataset.alt = p.alt;
  b.setAttribute('aria-pressed', 'false');
  b.setAttribute('aria-label', p.alt || 'Foto tanpa teks alternatif');
  const img = document.createElement('img');
  img.src = p.src;
  img.alt = '';
  img.loading = 'lazy';
  b.append(img);
  return b;
}
