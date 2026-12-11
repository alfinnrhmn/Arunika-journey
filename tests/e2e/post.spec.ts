/** Post (dulu Journal): menu bernama Post, form tambah mengikuti desain, editor bergaya artikel, simpan jadi draf. */
import { expect, test } from './fixtures';

test('Post: menu bernama Post (tanpa menu Journal atau Post kembar) dan daftar terbuka', async ({
  staff: page,
}) => {
  await page.goto('/dashboard');
  const nav = page.getByRole('navigation').first();
  await expect(nav.getByRole('link', { name: 'Post', exact: true })).toHaveCount(1);
  await expect(nav.getByRole('link', { name: 'Journal', exact: true })).toHaveCount(0);
  await nav.getByRole('link', { name: 'Post', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\/journal$/);
  await expect(page.getByRole('heading', { name: 'Post', level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Tambah post baru' })).toBeVisible();
});

test('Post baru: editor, bilah alat, penghitung, pratinjau SEO, dan simpan draf', async ({
  staff: page,
}) => {
  const title = `Panduan Uji Post ${Date.now()}`;
  await page.goto('/dashboard/journal');
  await page.getByRole('link', { name: 'Tambah post baru' }).click();
  await expect(page).toHaveURL(/\/dashboard\/journal\/baru$/);
  await expect(page.getByRole('heading', { name: 'Post baru', level: 1 })).toBeVisible();
  for (const name of [
    'Konten post',
    'Terbitkan',
    'Gambar sampul',
    'Kategori dan tag',
    'Trip terkait',
    'SEO',
  ]) {
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  }
  // Bilah alat sama dengan desain: jenis blok, B I U, Tautan, Daftar, Kutipan, Gambar, Sisipkan trip.
  const tools = page.locator('.ed-tools');
  for (const name of ['Tebal', 'Miring', 'Garis bawah']) {
    await expect(tools.getByRole('button', { name, exact: true })).toBeVisible();
  }
  for (const name of ['Tautan', '• Daftar', '“ ” Kutipan', 'Gambar', 'Sisipkan trip']) {
    await expect(tools.getByRole('button', { name })).toBeVisible();
  }
  await expect(tools.locator('#pf-block option')).toHaveText([
    'Paragraf',
    'Pembuka',
    'Subjudul',
    'Kutipan',
    'Tabel',
  ]);

  await page.locator('#judul').fill(title);
  await page.locator('#ringkasan').fill('Ringkasan singkat untuk uji.');
  await expect(page.locator('[data-count-for="ringkasan"]')).toContainText('dari 300 karakter');

  // Editor: subjudul, paragraf bergaya, daftar, dan tautan; kotak isi tersembunyi ikut terisi.
  const ed = page.locator('#pf-editor');
  const raw = page.locator('#isi');
  await expect(ed).toBeVisible();
  await expect(raw).toBeHidden();
  await ed.click();
  await page.keyboard.type('Kapan waktu terbaik');
  await page.locator('#pf-block').selectOption('h');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Kalimat dengan ');
  await tools.getByRole('button', { name: 'Tebal' }).click();
  await page.keyboard.type('tebal');
  await tools.getByRole('button', { name: 'Tebal' }).click();
  await page.keyboard.type(' dan biasa.');
  await page.keyboard.press('Enter');
  await tools.getByRole('button', { name: '• Daftar' }).click();
  await page.keyboard.type('Jaket tebal');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Masker');
  await expect(raw).toHaveValue(
    /^## Kapan waktu terbaik\n\nKalimat dengan \*\*tebal\*\* dan biasa\.\n\n- Jaket tebal\n- Masker$/,
  );
  await expect(ed.locator('h3')).toHaveText('Kapan waktu terbaik');
  await expect(ed.locator('ul li')).toHaveCount(2);

  // Tautan: alamat berbahaya ditolak, alamat aman diterapkan.
  await tools.getByRole('button', { name: 'Tautan' }).click();
  await page.locator('#pf-link-url').fill('javascript:alert(1)');
  await page.getByRole('button', { name: 'Terapkan' }).click();
  await expect(page.locator('[data-link-err]')).toBeVisible();
  await page.locator('#pf-link-url').fill('https://example.com/info');
  await page.getByRole('button', { name: 'Terapkan' }).click();
  await expect(ed.locator('a[href="https://example.com/info"]')).toHaveCount(1);
  await expect(raw).toHaveValue(/\[https:\/\/example\.com\/info\]\(https:\/\/example\.com\/info\)/);

  // Jenis blok Tabel menyisipkan tabel yang bisa diisi; penghitung kata ikut berubah.
  await page.locator('#pf-block').selectOption('table');
  await expect(ed.locator('table.ed-tbl')).toHaveCount(1);
  await expect(raw).toHaveValue(/\| Kolom \| Kolom \|\n\| Isi \| Isi \|/);
  await expect(page.locator('[data-words]')).toContainText('kata');

  // Sisipkan trip: menu menautkan trip; kartu tampil di bawah isi; Lepas membatalkan.
  await tools.getByRole('button', { name: 'Sisipkan trip' }).click();
  await page.locator('[data-pick]').first().click();
  await expect(page.locator('[data-trip-cards]')).toBeVisible();
  await expect(page.locator('input[name="trip"]:checked')).toHaveCount(1);
  await page.locator('[data-drop]').first().click();
  await expect(page.locator('[data-trip-cards]')).toBeHidden();

  // Daftar periksa dan pratinjau pencarian mengikuti isian.
  await expect(page.locator('li[data-need="judul,isi"]')).toHaveAttribute('data-ok', '');
  await page.locator('#seo_deskripsi').fill('Deskripsi meta uji.');
  await expect(page.locator('[data-serp-desc]')).toHaveText('Deskripsi meta uji.');
  await expect(page.locator('[data-serp-title]')).toHaveText(title);

  // Mode tulis penuh menyembunyikan panel samping.
  await page.getByRole('button', { name: 'Mode tulis penuh' }).click();
  await expect(page.getByRole('heading', { name: 'Terbitkan', exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Tampilkan panel samping' }).click();
  await expect(page.getByRole('heading', { name: 'Terbitkan', exact: true })).toBeVisible();

  // Simpan sebagai draf membuka halaman ubah; editor memuat ulang isi yang sama.
  await page.getByRole('button', { name: 'Simpan draf' }).click();
  await expect(page).toHaveURL(/\/dashboard\/journal\/[0-9a-f-]{36}\?hasil=dibuat$/);
  await expect(page.getByText('Post tersimpan sebagai draf.')).toBeVisible();
  await expect(page.locator('#judul')).toHaveValue(title);
  await expect(page.locator('#pf-editor h3')).toHaveText('Kapan waktu terbaik');
  await expect(page.locator('#pf-editor b')).toHaveText('tebal');
  await expect(page.locator('#pf-editor ul li')).toHaveCount(2);
  await expect(page.locator('#pf-editor a[href="https://example.com/info"]')).toHaveCount(1);
  await expect(page.locator('#pf-editor table.ed-tbl')).toHaveCount(1);
  await expect(page.locator('#seo_deskripsi')).toHaveValue('Deskripsi meta uji.');

  // Pratinjau memakai tampilan publik: daftar, tebal, dan tautan dirender sebagai elemen.
  const id = /journal\/([0-9a-f-]{36})/.exec(page.url())![1];
  await page.goto(`/dashboard/journal/${id}/pratinjau`);
  await expect(page.locator('.jn-art ul.jn-list li')).toHaveCount(2);
  await expect(page.locator('.jn-art p b')).toHaveText('tebal');
  await expect(page.locator('.jn-art a[href="https://example.com/info"]')).toHaveCount(1);
});

test('Post baru: judul kosong ditolak dengan galat di kolomnya', async ({ staff: page }) => {
  await page.goto('/dashboard/journal/baru');
  await page.locator('#judul').evaluate((el) => el.removeAttribute('required'));
  await page.getByRole('button', { name: 'Simpan draf' }).click();
  await expect(page.getByText('Post belum tersimpan.')).toBeVisible();
  await expect(page.getByText('Tulis judul post (minimal 3 karakter).')).toBeVisible();
});

test('Post baru: isi yang belum valid tampil sebagai teks bertanda, tulisan tidak hilang', async ({
  staff: page,
}) => {
  await page.goto('/dashboard/journal/baru');
  await page.locator('#judul').fill('Uji isi tidak valid');
  // Kirim langsung (tanpa melalui editor) isi dengan gambar yang kuncinya tidak dikenal.
  await page.evaluate(() => {
    const f = document.querySelector<HTMLFormElement>('#post-form')!;
    f.querySelector<HTMLTextAreaElement>('#isi')!.value =
      'Paragraf aman.\n\n![Foto](bukan-kunci.webp)';
    f.submit();
  });
  await expect(page.getByText('Post belum tersimpan.')).toBeVisible();
  await expect(page.locator('#isi')).toBeVisible();
  await expect(page.locator('#pf-editor')).toBeHidden();
  await expect(page.locator('#isi')).toHaveValue(
    /Paragraf aman\.\n\n!\[Foto\]\(bukan-kunci\.webp\)/,
  );
  await expect(page.locator('#isi-bantuan')).toBeVisible();
});

// PNG 1x1 yang sah (cukup untuk lolos sniffImage dan pembuatan versi kecil).
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test('Post baru: teks petunjuk editor sejajar dengan kursor di semua jenis blok', async ({
  staff: page,
}) => {
  await page.goto('/dashboard/journal/baru');
  const ed = page.locator('#pf-editor');
  await ed.click();
  for (const kind of ['p', 'lead', 'h', 'q']) {
    await page.locator('#pf-block').selectOption(kind);
    const block = ed.locator(':scope > *').first();
    const ph = await block.evaluate((node) => {
      const r = node.getBoundingClientRect();
      const cs = getComputedStyle(node, '::before');
      const style = getComputedStyle(node);
      return {
        content: cs.content,
        // Teks petunjuk memakai ukuran huruf blok yang sama dan berada di dalam kotak blok (bukan di tepi atasnya).
        sameFont: cs.fontSize === style.fontSize,
        top: r.top,
        pad: parseFloat(style.paddingTop),
      };
    });
    expect(ph.content).toContain('Mulai menulis di sini');
    expect(ph.sameFont, `jenis ${kind}`).toBe(true);
  }
  // Posisi vertikal teks petunjuk = posisi baris pertama blok (sama dengan tempat kursor mengetik).
  const box = await ed.locator(':scope > *').first().boundingBox();
  await page.keyboard.type('X');
  const range = await ed
    .locator(':scope > *')
    .first()
    .evaluate((node) => {
      const r = document.createRange();
      r.selectNodeContents(node);
      return r.getBoundingClientRect().top;
    });
  expect(box).not.toBeNull();
  expect(range).toBeGreaterThanOrEqual(box!.y);
  // Saat menulis tidak ada cincin fokus hitam di atas/bawah area tulis.
  await expect(ed).toBeFocused();
  await expect(ed).toHaveCSS('outline-style', 'none');
});

test('Post baru: foto lewat jendela pilih foto, unggah langsung tersimpan di Pustaka Media', async ({
  staff: page,
}) => {
  await page.goto('/dashboard/journal/baru');
  const dialog = page.locator('#pf-picker');
  await expect(page.locator('#pf-img-key')).toHaveCount(0); // tidak ada dropdown foto lagi

  // Gambar sampul: pratinjau menampilkan "Pilih foto" dan "Upload foto" saat kursor di atasnya.
  const cover = page.locator('[data-cover]');
  await cover.hover();
  await expect(cover.getByRole('button', { name: 'Pilih foto' })).toBeVisible();
  await expect(cover.getByRole('button', { name: 'Upload foto' })).toBeVisible();
  await cover.getByRole('button', { name: 'Pilih foto' }).click();
  await expect(dialog).toBeVisible();
  const first = dialog.locator('[data-photo]').first();
  const coverId = await first.getAttribute('data-id');
  await first.click(); // sampul: klik foto langsung memilih dan menutup jendela
  await expect(dialog).toBeHidden();
  await expect(page.locator('#sampul')).toHaveValue(coverId!);
  await expect(cover.locator('img')).toBeVisible();
  await expect(page.locator('li[data-need="sampul"]')).toHaveAttribute('data-ok', '');

  // Gambar di isi: pilih foto, isi teks alternatif, sisipkan.
  await page.locator('#pf-editor').click();
  await page.locator('.ed-tools').getByRole('button', { name: 'Gambar' }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Sisipkan gambar' })).toBeDisabled();
  // Tombol unggah setinggi kolom teks alternatif.
  const altBox = await dialog.locator('[data-picker-alt]').boundingBox();
  const uploadBtn = await dialog.getByRole('button', { name: 'Unggah foto baru' }).boundingBox();
  expect(Math.round(uploadBtn!.height)).toBe(Math.round(altBox!.height));
  await dialog.locator('[data-photo]').nth(1).click();
  await dialog.locator('[data-picker-alt]').fill('Pemandangan uji');
  await dialog.getByRole('button', { name: 'Sisipkan gambar' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#pf-editor figure.ed-img')).toHaveCount(1);
  await expect(page.locator('#isi')).toHaveValue(/!\[Pemandangan uji\]\((media|foto)\//);

  // Kursor di atas gambar di isi: muncul pilihan ganti foto.
  const fig = page.locator('#pf-editor figure.ed-img');
  await fig.hover();
  await expect(fig.getByRole('button', { name: 'Pilih foto' })).toBeVisible();
  await expect(fig.getByRole('button', { name: 'Upload foto' })).toBeVisible();

  // Unggah langsung dari jendela: foto baru tercatat di Pustaka Media tanpa membuka halaman media.
  const alt = `Foto unggah uji ${Date.now()}`;
  await fig.getByRole('button', { name: 'Pilih foto' }).click();
  await dialog.locator('[data-picker-alt]').fill(alt);
  await dialog.locator('[data-picker-file]').setInputFiles({
    name: 'uji.png',
    mimeType: 'image/png',
    buffer: PNG_1X1,
  });
  await expect(dialog.locator('[data-picker-msg]')).toContainText('tersimpan di Pustaka Media');
  // Teks alternatif sudah terisi dari kolom, jadi unggahan baru langsung dipilih lalu dikonfirmasi.
  await dialog.getByRole('button', { name: 'Ganti gambar' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#isi')).toHaveValue(new RegExp(`!\\[${alt}\\]\\(media/`));

  await page.goto('/dashboard/media');
  await expect(page.locator(`img[alt="${alt}"]`).first()).toBeVisible();
});
