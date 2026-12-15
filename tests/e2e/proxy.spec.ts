import { expect, test } from '@playwright/test';

// Di produksi aplikasi berada di belakang Caddy: Host adalah domain situs dan HTTPS berakhir di proxy. Uji lain
// memakai localhost, jadi tidak pernah melihat form yang ditolak karena alamat situs salah dibaca.
const host = 'arunika.example';
const viaProxy = (origin: string) => ({
  host,
  origin,
  'x-forwarded-proto': 'https',
  'x-forwarded-for': '203.0.113.7',
});

test('form dari domain asli lewat proxy diterima, dari situs lain ditolak', async ({ request }) => {
  for (const path of ['/cek-status', '/dashboard/masuk']) {
    const own = await request.post(path, {
      headers: viaProxy(`https://${host}`),
      form: { kode: 'X' },
    });
    expect(own.status(), path).not.toBe(403);

    const other = await request.post(path, {
      headers: viaProxy('https://situs-lain.example'),
      form: { kode: 'X' },
    });
    expect(other.status(), path).toBe(403);
  }
});
