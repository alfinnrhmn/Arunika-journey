import { describe, expect, it, vi } from 'vitest';
import {
  TURNSTILE_FIELD,
  TURNSTILE_MESSAGE,
  turnstileConfig,
  turnstileFormError,
  turnstileSiteKey,
  verifyTurnstile,
} from '../../src/server/turnstile';

const ON = { TURNSTILE_SITE: 'kunci-situs-uji', TURNSTILE_SECRET: 'r-uji' };
const reply = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('konfigurasi Turnstile', () => {
  it('mati bila salah satu kunci kosong', () => {
    expect(turnstileConfig({})).toBeNull();
    expect(turnstileConfig({ TURNSTILE_SITE: 'a' })).toBeNull();
    expect(turnstileConfig({ TURNSTILE_SECRET: 'b' })).toBeNull();
    expect(turnstileSiteKey({ TURNSTILE_SITE: ' ', TURNSTILE_SECRET: 'b' })).toBeNull();
    expect(turnstileSiteKey(ON)).toBe('kunci-situs-uji');
  });

  it('alamat verifikasi hanya bisa diganti di luar produksi', () => {
    const local = { ...ON, TURNSTILE_VERIFY_URL: 'http://127.0.0.1:9/verify' };
    expect(turnstileConfig(local)!.verifyUrl).toBe('http://127.0.0.1:9/verify');
    expect(turnstileConfig({ ...local, NODE_ENV: 'production' })!.verifyUrl).toBe(
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    );
  });
});

describe('verifyTurnstile', () => {
  it('mati: selalu lulus tanpa memanggil Cloudflare', async () => {
    const f = reply({ success: false });
    expect(await verifyTurnstile(undefined, { action: 'kontak', env: {}, fetchImpl: f })).toEqual({
      ok: true,
    });
    expect(f).not.toHaveBeenCalled();
  });

  it('token kosong atau bukan teks: missing, tanpa memanggil Cloudflare', async () => {
    const f = reply({ success: true, action: 'kontak' });
    for (const t of [undefined, '', '   ', 42, 'x'.repeat(3000)]) {
      expect(await verifyTurnstile(t, { action: 'kontak', env: ON, fetchImpl: f })).toEqual({
        ok: false,
        reason: 'missing',
      });
    }
    expect(f).not.toHaveBeenCalled();
  });

  it('mengirim rahasia, token, dan IP; lulus bila sukses dan aksi cocok', async () => {
    const f = reply({ success: true, action: 'bayar' });
    const r = await verifyTurnstile(' tok ', {
      action: 'bayar',
      ip: '203.0.113.9',
      env: ON,
      fetchImpl: f,
    });
    expect(r).toEqual({ ok: true });
    const [url, init] = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock
      .calls[0]!;
    expect(url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    const body = new URLSearchParams(init.body as URLSearchParams);
    expect(Object.fromEntries(body)).toEqual({
      secret: 'r-uji',
      response: 'tok',
      remoteip: '203.0.113.9',
    });
  });

  it('IP tidak dikenal tidak dikirim', async () => {
    const f = reply({ success: true, action: 'kontak' });
    await verifyTurnstile('tok', { action: 'kontak', ip: 'unknown', env: ON, fetchImpl: f });
    const init = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]![1];
    expect(new URLSearchParams(init.body as URLSearchParams).has('remoteip')).toBe(false);
  });

  it('gagal, atau token milik form lain: invalid', async () => {
    expect(
      await verifyTurnstile('tok', {
        action: 'kontak',
        env: ON,
        fetchImpl: reply({ success: false, 'error-codes': ['timeout-or-duplicate'] }),
      }),
    ).toEqual({ ok: false, reason: 'invalid' });
    expect(
      await verifyTurnstile('tok', {
        action: 'kontak',
        env: ON,
        fetchImpl: reply({ success: true, action: 'bayar' }),
      }),
    ).toEqual({ ok: false, reason: 'invalid' });
  });

  it('Cloudflare tidak terjangkau atau 5xx: unavailable (gagal tertutup)', async () => {
    const down = vi.fn(async () => {
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;
    expect(await verifyTurnstile('tok', { action: 'kontak', env: ON, fetchImpl: down })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(
      await verifyTurnstile('tok', { action: 'kontak', env: ON, fetchImpl: reply({}, 503) }),
    ).toEqual({ ok: false, reason: 'unavailable' });
    const notJson = vi.fn(
      async () => new Response('<html>', { status: 200 }),
    ) as unknown as typeof fetch;
    expect(await verifyTurnstile('tok', { action: 'kontak', env: ON, fetchImpl: notJson })).toEqual(
      {
        ok: false,
        reason: 'unavailable',
      },
    );
  });
});

describe('turnstileFormError', () => {
  it('mati: null; aktif tanpa token: pesan "missing"', async () => {
    const form = new FormData();
    expect(await turnstileFormError(form, 'kontak', '1.2.3.4', {})).toBeNull();
    expect(await turnstileFormError(form, 'kontak', '1.2.3.4', ON)).toBe(TURNSTILE_MESSAGE.missing);
    expect(await turnstileFormError(null, 'kontak', '1.2.3.4', ON)).toBe(TURNSTILE_MESSAGE.missing);
    form.set(TURNSTILE_FIELD, 'tok');
    expect(TURNSTILE_FIELD).toBe('cf-turnstile-response');
  });
});
