import { describe, expect, it } from 'vitest';
import {
  eventLabel,
  requestFlash,
  requestTone,
  safeBack,
} from '../../src/components/dashboard/lib';

describe('safeBack: detail Request sebagai asal', () => {
  it('menerima /dashboard/request/<uuid> dan menolak yang bukan uuid', () => {
    const id = '01a25ef9-ade8-7f25-8962-016945f35165';
    expect(safeBack(`/dashboard/request/${id}`, '/dashboard/request')).toBe(
      `/dashboard/request/${id}`,
    );
    expect(safeBack('/dashboard/request/xyz', '/dashboard/request')).toBe('/dashboard/request');
  });
});

describe('safeBack (Request Private Trip)', () => {
  const base = '/dashboard/request';

  it('menerima jalur daftar Request beserta filternya', () => {
    expect(safeBack('/dashboard/request', base)).toBe('/dashboard/request');
    expect(safeBack('/dashboard/request?tab=menyusun&q=bromo&hal=2', base)).toBe(
      '/dashboard/request?tab=menyusun&q=bromo&hal=2',
    );
  });

  it.each([
    ['https://evil.example/x'],
    ['//evil.example'],
    ['/dashboard/request/../pengaturan'],
    ['/dashboard/request\evil'],
    ['/dashboard/reservasi'],
    ['/dashboard/requestx'],
    ['/dashboard/request?q=<script>'],
    ['javascript:alert(1)'],
    [''],
  ])('menolak %s dan kembali ke daftar', (value) => {
    expect(safeBack(value, base)).toBe(base);
  });

  it('jalur Pembayaran diterima hanya bila basisnya Pembayaran', () => {
    const pay = '/dashboard/pembayaran';
    expect(safeBack('/dashboard/pembayaran?tab=semua', pay)).toBe(
      '/dashboard/pembayaran?tab=semua',
    );
    expect(safeBack('/dashboard/pembayaran', '/dashboard/reservasi')).toBe('/dashboard/reservasi');
    expect(safeBack('//evil.example', pay)).toBe(pay);
    const id = '01a25e74-1f2b-7111-aaad-919c9a7084a0';
    expect(
      safeBack(`/dashboard/pembayaran/${id}?balik=%2Fdashboard%2Fpembayaran%3Ftab%3Dsemua`, pay),
    ).toBe(`/dashboard/pembayaran/${id}?balik=%2Fdashboard%2Fpembayaran%3Ftab%3Dsemua`);
    expect(safeBack('/dashboard/pembayaran/xyz', pay)).toBe(pay);
    expect(safeBack(`/dashboard/pembayaran/${id}`, '/dashboard/reservasi')).toBe(
      '/dashboard/reservasi',
    );
    expect(safeBack('/dashboard/refund?tab=riwayat', '/dashboard/refund')).toBe(
      '/dashboard/refund?tab=riwayat',
    );
  });

  it('tanpa nilai: bawaan daftar Request; bawaan Reservasi tetap utuh', () => {
    expect(safeBack(null, base)).toBe(base);
    expect(safeBack(undefined)).toBe('/dashboard/reservasi');
    expect(safeBack('/dashboard/reservasi?tab=confirmed')).toBe(
      '/dashboard/reservasi?tab=confirmed',
    );
    expect(safeBack('/dashboard/request?tab=ditutup')).toBe('/dashboard/reservasi');
  });
});

describe('requestFlash', () => {
  it('memetakan kunci tetap ke teks; galat menang atas hasil', () => {
    expect(requestFlash('ambil', null)).toMatchObject({ tone: 'ok' });
    expect(requestFlash(null, 'status')).toMatchObject({ tone: 'bad' });
    expect(requestFlash('ambil', 'alasan')?.tone).toBe('bad');
  });

  it('kunci tak dikenal (termasuk nama properti bawaan objek) diabaikan, tidak dipantulkan', () => {
    for (const key of ['tidak-ada', '__proto__', 'constructor', 'toString', '<script>']) {
      expect(requestFlash(key, null)).toBeNull();
      expect(requestFlash(null, key)).toBeNull();
    }
    expect(requestFlash(null, null)).toBeNull();
  });
});

describe('requestTone dan eventLabel', () => {
  it('warna status', () => {
    expect(requestTone('pending_review')).toBe('warn');
    expect(requestTone('in_progress')).toBe('info');
    expect(requestTone('approved')).toBe('ok');
    expect(requestTone('declined')).toBe('neutral');
    expect(requestTone('apa-saja')).toBe('neutral');
  });

  it('peristiwa permintaan punya kalimat; kode tak dikenal tidak dipantulkan mentah', () => {
    expect(eventLabel('quote_request.submitted')).toBe('Permintaan diterima');
    expect(eventLabel('quote_request.declined')).toMatch(/tidak dilanjutkan/i);
    expect(eventLabel('quote_request.rahasia')).toBe('Perubahan tercatat');
  });
});
