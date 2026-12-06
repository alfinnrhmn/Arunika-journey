import { describe, expect, it } from 'vitest';
import {
  EMAIL_TEMPLATES,
  EmailSendError,
  emailRuntime,
  dummyTransport,
  logTransport,
  renderEmail,
  resendTransport,
  siteLink,
  transportFromEnv,
  unsubscribeHeaders,
  wibText,
} from '../../src/server/email';

const SITE = 'https://arunika.example';

describe('renderEmail', () => {
  const samples: Record<string, Record<string, unknown>> = {
    quote_request_received: { code: 'RQ-2611-0001', name: 'Sinta' },
    contact_received: { name: 'Sinta', topic: 'Open Trip' },
    proposal_sent: {
      code: 'RQ-2611-0001',
      name: 'Sinta',
      link: '/private-trip/proposal/RQ-2611-0001?t=abc',
      validUntil: '2026-12-10T16:59:59.000Z',
    },
    private_booking_created: {
      kode_booking: 'ARJ-2611-0001',
      nama: 'Sinta',
      total: 'Rp 14.500.000',
      dp: 'Rp 4.350.000',
      batas: '2026-12-03T03:00:00.000Z',
      link: '/pesanan/ARJ-2611-0001?t=xyz',
    },
    balance_paid: {
      kode_booking: 'ARJ-2611-0003',
      nama: 'Budi',
      jumlah: 'Rp 1.400.000',
      total: 'Rp 2.000.000',
    },
    booking_moved: {
      kode_booking: 'ARJ-2611-0003',
      nama: 'Budi',
      paket: 'Bromo Sunrise',
      tanggal_lama: '2027-01-11',
      tanggal_baru: '2027-02-15',
      jatuh_tempo: '8 Feb 2027',
    },
    review_invite: {
      nama: 'Budi',
      kode_booking: 'ARJ-2611-0003',
      paket: 'Bromo Sunrise',
      link: '/ulasan?t=abc.def',
      batas_hari: 90,
    },
    waitlist_schedule_open: {
      paket: 'Bromo Sunrise',
      link: '/trips/bromo-sunrise#pesan',
      unsubscribe: '/beri-tahu/berhenti?t=abc.def',
    },
    booking_party_changed: {
      kode_booking: 'ARJ-2611-0003',
      nama: 'Budi',
      paket: 'Bromo Sunrise',
      tanggal: '2027-01-11',
      peserta_lama: '3 dewasa',
      peserta_baru: '2 dewasa',
      total: 'Rp 2.000.000',
      dibayar: 'Rp 2.500.000',
      refund: 'Rp 250.000',
    },
    booking_cancelled: {
      kode_booking: 'ARJ-2611-0003',
      nama: 'Budi',
      oleh: 'tim',
      alasan: 'Jadwal dibatalkan karena cuaca',
      refund: 'Rp 1.000.000',
    },
    cancel_request_declined: {
      kode_booking: 'ARJ-2611-0003',
      nama: 'Budi',
      alasan: 'Sudah lewat batas',
    },
    refund_approved: { kode_booking: 'ARJ-2611-0003', nama: 'Budi', jumlah: 'Rp 1.000.000' },
    refund_rejected: { kode_booking: 'ARJ-2611-0003', nama: 'Budi', alasan: 'Di luar kebijakan' },
    refund_processed: { kode_booking: 'ARJ-2611-0003', nama: 'Budi', jumlah: 'Rp 1.000.000' },
    balance_reminder: {
      kode_booking: 'ARJ-2611-0003',
      nama: 'Budi',
      sisa: 'Rp 1.400.000',
      jatuh_tempo: '2027-01-13',
    },
    balance_overdue: {
      kode_booking: 'ARJ-2611-0003',
      nama: 'Budi',
      sisa: 'Rp 1.400.000',
      jatuh_tempo: '2027-01-13',
      batal_otomatis: '2027-01-16',
    },
    balance_extended: {
      kode_booking: 'ARJ-2611-0003',
      nama: 'Budi',
      sisa: 'Rp 1.400.000',
      jatuh_tempo: '2027-01-20',
    },
    staff_password_reset: {
      nama: 'Bagas',
      menit: 60,
      link: '/dashboard/atur-sandi/tokenacak',
    },
    staff_access_requested: {
      nama: 'Reza',
      pemohon: '<b>Calon</b>',
      catatan: '<script>x</script>',
      link: '/dashboard/pengguna',
    },
    staff_invite: {
      nama: 'Bagas',
      pengundang: 'Reza',
      pesan: 'Selamat bergabung',
      hari: 7,
      link: '/dashboard/undangan/tokenacak',
    },
    private_booking_link: {
      kode_booking: 'ARJ-2611-0001',
      nama: 'Sinta',
      total: 'Rp 14.500.000',
      dp: 'Rp 4.350.000',
      batas: '2026-12-03T03:00:00.000Z',
      link: '/pesanan/ARJ-2611-0001?t=xyz',
    },
    booking_pending_payment: {
      kode_booking: 'ARJ-2611-0002',
      nama: 'Budi',
      paket: 'Bromo',
      tanggal: '2027-01-10',
      total: 'Rp 1.000.000',
      dp: 'Rp 300.000',
      batas_bayar: '2026-12-01T03:00:00.000Z',
    },
    booking_confirmed: {
      kode_booking: 'ARJ-2611-0002',
      nama: 'Budi',
      paket: 'Bromo',
      tanggal: '2027-01-10',
      total: 'Rp 1.000.000',
      dp: 'Rp 300.000',
    },
    payment_rejected: {
      kode_booking: 'ARJ-2611-0002',
      nama: 'Budi',
      alasan: 'Nominal tidak sesuai',
    },
  };

  it('semua template yang diantrekan di aplikasi punya isi', () => {
    expect([...EMAIL_TEMPLATES].sort()).toEqual(Object.keys(samples).sort());
    for (const [t, p] of Object.entries(samples)) {
      const r = renderEmail(t, p, SITE)!;
      expect(r.subject.length).toBeGreaterThan(5);
      expect(r.text).toContain('Tim Arunika Journey');
      expect(r.html).toContain('<html');
      expect(r.text).not.toMatch(/undefined|\[object/);
    }
  });

  it('staff_invite: tautan hanya ke situs sendiri, pesan di-escape, tanpa pesan tetap rapi', () => {
    const ok = renderEmail('staff_invite', samples.staff_invite!, SITE)!;
    expect(ok.text).toContain('https://arunika.example/dashboard/undangan/tokenacak');
    expect(ok.text).toContain('Admin Operasional');
    const evil = renderEmail(
      'staff_invite',
      {
        nama: 'X',
        pengundang: '<b>Reza</b>',
        pesan: '<script>alert(1)</script>',
        link: 'https://jahat.example/x',
      },
      SITE,
    )!;
    expect(evil.html).not.toContain('<script>');
    expect(evil.html).not.toContain('jahat.example');
    expect(evil.text).not.toContain('jahat.example');
    const bare = renderEmail('staff_invite', { nama: 'X', link: '/dashboard/undangan/t' }, SITE)!;
    expect(bare.text).not.toMatch(/undefined|\[object/);
  });

  it('email pemulihan dan permintaan akses: tautan hanya ke situs sendiri, isi dari pemohon di-escape', () => {
    const reset = renderEmail('staff_password_reset', samples.staff_password_reset!, SITE)!;
    expect(reset.text).toContain('https://arunika.example/dashboard/atur-sandi/tokenacak');
    expect(reset.text).toContain('60 menit');
    const evilLink = renderEmail(
      'staff_password_reset',
      { nama: 'X', menit: 60, link: '//jahat.example/x' },
      SITE,
    )!;
    expect(evilLink.html).not.toContain('jahat.example');
    const access = renderEmail('staff_access_requested', samples.staff_access_requested!, SITE)!;
    expect(access.html).not.toContain('<script>');
    expect(access.html).not.toContain('<b>Calon</b>');
    expect(access.text).toContain('https://arunika.example/dashboard/pengguna');
  });

  it('pemberitahuan waitlist: tautan berhenti di kaki email; tanpa tautan atau tautan luar, kaki dilewati', () => {
    const r = renderEmail('waitlist_schedule_open', samples.waitlist_schedule_open!, SITE)!;
    expect(r.text).toContain(
      `Berhenti dan hapus email saya dari daftar: ${SITE}/beri-tahu/berhenti?t=abc.def`,
    );
    expect(r.html).toContain(`href="${SITE}/beri-tahu/berhenti?t=abc.def"`);
    // Header List-Unsubscribe memakai endpoint satu klik dengan token yang sama.
    expect(r.unsubscribeUrl).toBe(`${SITE}/beri-tahu/satu-klik?t=abc.def`);
    expect(unsubscribeHeaders(r.unsubscribeUrl!)).toEqual({
      'List-Unsubscribe': `<${SITE}/beri-tahu/satu-klik?t=abc.def>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    // Email transaksional tidak punya header berhenti.
    expect(
      renderEmail('staff_access_requested', samples.staff_access_requested!, SITE)!.unsubscribeUrl,
    ).toBe(undefined);
    // Jalur selain halaman berhenti waitlist tidak dijadikan header satu klik.
    expect(
      renderEmail('waitlist_schedule_open', { paket: 'Bromo', unsubscribe: '/lain?t=abc' }, SITE)!
        .unsubscribeUrl,
    ).toBeUndefined();
    for (const unsubscribe of [undefined, 'https://jahat.example/x']) {
      const bare = renderEmail(
        'waitlist_schedule_open',
        { paket: 'Bromo', link: '/trips/b', unsubscribe },
        SITE,
      )!;
      expect(bare.text).not.toContain('Berhenti');
      expect(bare.html).not.toContain('jahat.example');
      expect(bare.unsubscribeUrl).toBeUndefined();
    }
  });

  it('template tidak dikenal menghasilkan null (termasuk nama bawaan objek)', () => {
    expect(renderEmail('tidak_ada', {}, SITE)).toBeNull();
    expect(renderEmail('constructor', {}, SITE)).toBeNull();
    expect(renderEmail('__proto__', {}, SITE)).toBeNull();
  });

  it('tautan bertoken menjadi URL penuh; tanggal dalam WIB', () => {
    const r = renderEmail('proposal_sent', samples.proposal_sent!, SITE)!;
    expect(r.text).toContain(`${SITE}/private-trip/proposal/RQ-2611-0001?t=abc`);
    expect(r.html).toContain(`href="${SITE}/private-trip/proposal/RQ-2611-0001?t=abc"`);
    // 16.59 UTC = 23.59 WIB
    expect(r.text).toContain('23.59 WIB');
  });

  it('nilai dari payload di-escape di HTML', () => {
    const r = renderEmail(
      'payment_rejected',
      {
        ...samples.payment_rejected,
        nama: '<script>alert(1)</script>',
        alasan: '"><img src=x onerror=1>',
      },
      SITE,
    )!;
    expect(r.html).not.toContain('<script>');
    expect(r.html).not.toContain('<img');
    expect(r.html).toContain('&lt;script&gt;');
    expect(r.text).toContain('<script>alert(1)</script>');
  });

  it('tautan ke host lain atau skema asing dibuang, tombol ikut hilang', () => {
    for (const bad of [
      'https://jahat.example/x',
      '//jahat.example',
      'javascript:alert(1)',
      '\\\\x',
      '/a b',
      '',
    ]) {
      expect(siteLink(SITE, bad)).toBe('');
    }
    const r = renderEmail(
      'proposal_sent',
      { ...samples.proposal_sent, link: 'https://jahat.example/x' },
      SITE,
    )!;
    expect(r.html).not.toContain('jahat.example');
    expect(r.html).not.toContain('href=""');
    expect(r.text).not.toContain('jahat.example');
  });

  it('garis miring di akhir alamat situs tidak menggandakan', () => {
    expect(siteLink('https://a.example/', '/x')).toBe('https://a.example/x');
  });

  it('wibText: ISO jadi WIB; bukan tanggal jadi kosong', () => {
    expect(wibText('2026-12-03T03:00:00.000Z')).toMatch(/10\.00 WIB$/);
    expect(wibText('bukan tanggal')).toBe('');
    expect(wibText(undefined)).toBe('');
  });
});

describe('transport', () => {
  const mail = { from: 'A <a@x.id>', to: 'p@y.id', subject: 'S', text: 't', html: 'h' };

  it('resend: kirim JSON dengan kunci; sukses tidak melempar', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const t = resendTransport('kunci-rahasia', (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch);
    await t.send(mail);
    expect(seen!.url).toBe('https://api.resend.com/emails');
    expect((seen!.init.headers as Record<string, string>).Authorization).toBe(
      'Bearer kunci-rahasia',
    );
    expect(JSON.parse(seen!.init.body as string)).toMatchObject({
      from: mail.from,
      to: [mail.to],
      subject: 'S',
    });
    expect(JSON.parse(seen!.init.body as string).headers).toBeUndefined();
  });

  it('resend: header tambahan (List-Unsubscribe) ikut dikirim', async () => {
    let body: Record<string, unknown> = {};
    const t = resendTransport('kunci-rahasia', (async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch);
    await t.send({ ...mail, headers: { 'List-Unsubscribe': '<https://x.id/u>' } });
    expect(body.headers).toEqual({ 'List-Unsubscribe': '<https://x.id/u>' });
  });

  it.each([
    [500, true],
    [429, true],
    [408, true],
    [422, false],
    [401, false],
  ])('resend: status %i retryable=%s', async (status, retryable) => {
    const t = resendTransport(
      'k',
      (async () =>
        new Response('{"secret":"jangan-bocor"}', { status })) as unknown as typeof fetch,
    );
    const e = await t.send(mail).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(EmailSendError);
    expect((e as EmailSendError).retryable).toBe(retryable);
    expect((e as EmailSendError).message).not.toContain('jangan-bocor');
  });

  it('resend: kegagalan jaringan dapat diulang dan pesannya tidak memuat kunci', async () => {
    const t = resendTransport('kunci-rahasia', (async () => {
      throw new Error('getaddrinfo ENOTFOUND kunci-rahasia');
    }) as unknown as typeof fetch);
    const e = (await t.send(mail).then(
      () => null,
      (x: unknown) => x,
    )) as EmailSendError;
    expect(e.retryable).toBe(true);
    expect(e.message).not.toContain('kunci-rahasia');
  });

  it('transport log tidak mencetak isi, tautan, atau nama penerima', async () => {
    const lines: string[] = [];
    await logTransport((l) => lines.push(l)).send({
      ...mail,
      text: 'https://x/pesanan?t=TOKEN',
      to: 'sinta@gmail.com',
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/TOKEN|sinta/);
    expect(lines[0]).toContain('@gmail.com');
  });
});

describe('konfigurasi dari lingkungan', () => {
  it('kunci + pengirim: Resend', () => {
    expect(transportFromEnv({ EMAIL_API_KEY: 'k', EMAIL_FROM: 'A <a@x.id>' })!.transport.name).toBe(
      'resend',
    );
  });
  it('tanpa kunci: dev memakai log, produksi tidak ada pengirim', () => {
    expect(transportFromEnv({ NODE_ENV: 'development' })!.transport.name).toBe('log');
    expect(transportFromEnv({ NODE_ENV: 'production' })).toBeNull();
    expect(transportFromEnv({ NODE_ENV: 'production', EMAIL_API_KEY: 'k' })).toBeNull();
  });
  it('EMAIL_TRANSPORT=dummy: pengirim dummy di produksi juga, menang atas kunci', () => {
    for (const env of [
      { NODE_ENV: 'production', EMAIL_TRANSPORT: 'dummy' },
      {
        NODE_ENV: 'production',
        EMAIL_TRANSPORT: ' Dummy ',
        EMAIL_API_KEY: 'k',
        EMAIL_FROM: 'a@x.id',
      },
      { NODE_ENV: 'development', EMAIL_TRANSPORT: 'dummy' },
    ]) {
      expect(transportFromEnv(env)!.transport.name).toBe('dummy');
    }
    expect(transportFromEnv({ NODE_ENV: 'production', EMAIL_TRANSPORT: 'dummy' })!.from).toContain(
      'noreply@',
    );
    expect(
      emailRuntime({
        NODE_ENV: 'production',
        EMAIL_TRANSPORT: 'dummy',
        PUBLIC_SITE_URL: 'https://a.id',
      })!.transport.name,
    ).toBe('dummy');
    // Tetap butuh alamat situs di produksi agar tautan yang dirender benar.
    expect(emailRuntime({ NODE_ENV: 'production', EMAIL_TRANSPORT: 'dummy' })).toBeNull();
    expect(transportFromEnv({ NODE_ENV: 'production', EMAIL_TRANSPORT: 'resend' })).toBeNull();
  });
  it('transport dummy tidak mencetak isi atau nama penerima', async () => {
    const lines: string[] = [];
    await dummyTransport((l) => lines.push(l)).send({
      from: 'A <a@x.id>',
      subject: 'Uji',
      html: '<p>Uji</p>',
      text: 'https://x/pesanan?t=TOKEN',
      to: 'sinta@gmail.com',
    });
    expect(lines[0]).toContain('(dummy, tidak dikirim)');
    expect(lines[0]).not.toMatch(/TOKEN|sinta/);
  });
  it('produksi wajib PUBLIC_SITE_URL; dev punya bawaan', () => {
    const prod = { NODE_ENV: 'production', EMAIL_API_KEY: 'k', EMAIL_FROM: 'a@x.id' };
    expect(emailRuntime(prod)).toBeNull();
    expect(emailRuntime({ ...prod, PUBLIC_SITE_URL: 'https://a.id' })!.siteUrl).toBe(
      'https://a.id',
    );
    expect(emailRuntime({ NODE_ENV: 'development' })!.siteUrl).toBe('http://localhost:4321');
  });
});
