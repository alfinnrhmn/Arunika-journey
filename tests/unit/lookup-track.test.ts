import { describe, expect, it } from 'vitest';
import { lookupTrack, paymentRowText } from '../../src/components/private-trip/proposal/lib';
import {
  sampleLookupView,
  type LookupBooking,
  type RequestLookupView,
} from '../../src/content/private-proposal';

const booking = (over: Partial<LookupBooking> = {}): LookupBooking => ({
  code: 'ARJ-2612-0001',
  status: 'pending_payment',
  totalAmount: 5_000_000,
  dpAmount: 1_500_000,
  holdExpiresAt: new Date('2026-12-13T08:08:00Z'),
  dp: 'none',
  ...over,
});

function converted(b: LookupBooking | null): RequestLookupView {
  const v = sampleLookupView('disetujui');
  v.request.status = 'converted';
  v.booking = b;
  return v;
}

describe('Cek Status permintaan yang sudah jadi booking', () => {
  it('menunggu DP: langkah berjalan menyebut nominal, batas bayar, dan halaman pembayaran', () => {
    const track = lookupTrack(converted(booking()));
    const current = track.find((t) => t.state === 'current')!;
    expect(current.title).toBe('Bayar DP');
    expect(current.desc).toContain('1.500.000');
    expect(current.desc).toContain('halaman pembayaran');
    expect(track.at(-1)).toMatchObject({ state: 'todo', title: 'Reservasi Confirmed' });
    expect(track.filter((t) => t.state === 'done')).toHaveLength(4);
  });

  it('bukti sedang diperiksa, ditolak, dan lunas masing-masing punya langkahnya', () => {
    expect(
      lookupTrack(converted(booking({ dp: 'verifying' }))).find((t) => t.state === 'current')!
        .title,
    ).toBe('Bukti transfer diperiksa');
    expect(
      lookupTrack(converted(booking({ dp: 'rejected' }))).find((t) => t.state === 'current')!.title,
    ).toBe('Bukti transfer ditolak');
    const paid = lookupTrack(converted(booking({ status: 'confirmed', dp: 'paid' })));
    expect(paid.every((t) => t.state === 'done')).toBe(true);
  });

  it('booking sudah tidak menunggu pembayaran: tidak menyuruh membayar', () => {
    const track = lookupTrack(converted(booking({ status: 'expired' })));
    expect(track.at(-1)!.title).toBe('Tagihan DP tidak aktif');
  });

  it('tanpa data booking tetap menampilkan linimasa sampai booking dibuat', () => {
    expect(lookupTrack(converted(null))).toHaveLength(4);
  });

  it('teks baris Pembayaran mengikuti keadaan DP', () => {
    expect(paymentRowText(booking())).toBe('Menunggu pembayaran DP Rp 1.500.000');
    expect(paymentRowText(booking({ dp: 'verifying' }))).toContain('sedang diperiksa');
    expect(paymentRowText(booking({ dp: 'rejected' }))).toContain('ditolak');
    expect(paymentRowText(booking({ status: 'confirmed', dp: 'paid' }))).toContain(
      'sudah terverifikasi',
    );
    expect(paymentRowText(booking({ status: 'cancelled' }))).toBe('Tagihan DP tidak aktif');
  });
});
