import { describe, expect, it } from 'vitest';
import {
  emptyFilter,
  filterToParams,
  isFilterActive,
  matchesTripFilter,
  matchingSchedules,
  parseTripFilter,
  type FilterableTrip,
} from '../../src/features/trips/filters';

const params = (q: string) => new URLSearchParams(q);

const trip = (over: Partial<FilterableTrip> = {}): FilterableTrip => ({
  categories: ['keluarga'],
  region: 'Jawa Timur',
  durationDays: 2,
  basePrice: 1_250_000,
  badge: 'Terlaris',
  schedules: [
    { departureDate: '2026-12-12', seatsLeft: 3, bookable: true },
    { departureDate: '2027-01-09', seatsLeft: 0, bookable: false },
  ],
  ...over,
});

describe('parseTripFilter', () => {
  it('membuang nilai tak dikenal, menggandakan, dan membatasi panjang', () => {
    const f = parseTripFilter(
      params(
        'kategori=keluarga&kategori=keluarga&kategori=ngawur&bulan=2026-12&bulan=2026-13&bulan=bukan&kuota=tersedia&kuota=x&durasi=2&durasi=9&harga=1-2&harga=mahal&lokasi=Jawa+Timur&lokasi=&destinasi=bromo&destinasi=Bromo+Ngawur&pilihan=Terlaris',
      ),
    );
    expect(f).toEqual({
      kategori: ['keluarga'],
      lokasi: ['Jawa Timur'],
      destinasi: ['bromo'],
      bulan: ['2026-12'],
      kuota: ['tersedia'],
      durasi: ['2'],
      harga: ['1-2'],
      pilihan: ['Terlaris'],
    });
    expect(parseTripFilter(params('lokasi=' + 'a'.repeat(200))).lokasi[0]).toHaveLength(60);
    expect(
      parseTripFilter(params(Array.from({ length: 30 }, (_, i) => `lokasi=L${i}`).join('&')))
        .lokasi,
    ).toHaveLength(12);
  });

  it('filter kosong tidak aktif dan putaran parameter stabil', () => {
    expect(isFilterActive(parseTripFilter(params('')))).toBe(false);
    expect(isFilterActive(parseTripFilter(params('kuota=hampir')))).toBe(true);
    const f = parseTripFilter(params('durasi=2&kategori=solo&kategori=keluarga'));
    expect(filterToParams(f).toString()).toBe('kategori=solo&kategori=keluarga&durasi=2');
  });
});

describe('matchesTripFilter', () => {
  it('tanpa filter semua paket lolos', () => {
    expect(matchesTripFilter(trip(), emptyFilter())).toBe(true);
    expect(matchesTripFilter(trip({ schedules: [] }), emptyFilter())).toBe(true);
  });

  it('di dalam satu kelompok ATAU, antar kelompok DAN', () => {
    const f = { ...emptyFilter(), kategori: ['solo', 'keluarga'] };
    expect(matchesTripFilter(trip(), f)).toBe(true);
    expect(matchesTripFilter(trip({ categories: ['solo'] }), f)).toBe(true);
    expect(matchesTripFilter(trip({ categories: ['premium'] }), f)).toBe(false);
    expect(matchesTripFilter(trip({ categories: [] }), f)).toBe(false);
    const both = { ...f, lokasi: ['Bali'] };
    expect(matchesTripFilter(trip(), both)).toBe(false);
    expect(matchesTripFilter(trip({ region: 'Bali' }), both)).toBe(true);
  });

  it('durasi dan pita harga memakai batas bawah termasuk, batas atas tidak', () => {
    const d = (days: number, key: string) =>
      matchesTripFilter(trip({ durationDays: days }), { ...emptyFilter(), durasi: [key] });
    expect(d(1, '1')).toBe(true);
    expect(d(2, '1')).toBe(false);
    expect(d(4, '4')).toBe(true);
    expect(d(9, '4')).toBe(true);
    expect(d(3, '4')).toBe(false);

    const h = (price: number, key: string) =>
      matchesTripFilter(trip({ basePrice: price }), { ...emptyFilter(), harga: [key] });
    expect(h(999_999, 'lt1')).toBe(true);
    expect(h(1_000_000, 'lt1')).toBe(false);
    expect(h(1_000_000, '1-2')).toBe(true);
    expect(h(2_000_000, '1-2')).toBe(false);
    expect(h(2_000_000, '2-3')).toBe(true);
    expect(h(3_000_000, 'gt3')).toBe(true);
    expect(h(50_000_000, 'gt3')).toBe(true);
  });

  it('lencana dan wilayah kosong tidak pernah cocok dengan filter yang meminta nilainya', () => {
    expect(
      matchesTripFilter(trip({ badge: null }), { ...emptyFilter(), pilihan: ['Terlaris'] }),
    ).toBe(false);
    expect(
      matchesTripFilter(trip({ region: null }), { ...emptyFilter(), lokasi: ['Jawa Timur'] }),
    ).toBe(false);
  });

  it('bulan dan kuota berlaku pada jadwal yang SAMA', () => {
    // Desember punya kursi (sisa 3); Januari penuh. "Januari" + "masih ada kursi" tidak boleh lolos hanya karena
    // Desember punya kursi dan Januari ada.
    const jan = { ...emptyFilter(), bulan: ['2027-01'], kuota: ['tersedia'] };
    expect(matchesTripFilter(trip(), jan)).toBe(false);
    expect(
      matchesTripFilter(trip(), { ...emptyFilter(), bulan: ['2026-12'], kuota: ['tersedia'] }),
    ).toBe(true);
    expect(matchesTripFilter(trip(), { ...emptyFilter(), bulan: ['2027-01'] })).toBe(true);
    expect(
      matchesTripFilter(trip({ schedules: [] }), { ...emptyFilter(), bulan: ['2026-12'] }),
    ).toBe(false);
  });

  it('"hampir penuh" = bisa dipesan dengan sisa 1 sampai 5; penuh dan banyak kursi tidak', () => {
    const near = { ...emptyFilter(), kuota: ['hampir'] };
    const one = (seatsLeft: number, bookable = true) =>
      matchesTripFilter(
        trip({ schedules: [{ departureDate: '2026-12-12', seatsLeft, bookable }] }),
        near,
      );
    expect(one(5)).toBe(true);
    expect(one(1)).toBe(true);
    expect(one(6)).toBe(false);
    expect(one(0, false)).toBe(false);
    expect(one(3, false)).toBe(false);
  });
});

describe('matchingSchedules', () => {
  it('mengembalikan hanya jadwal yang memenuhi bulan dan kuota, urutan dipertahankan', () => {
    const t = trip();
    expect(matchingSchedules(t.schedules, emptyFilter())).toHaveLength(2);
    expect(
      matchingSchedules(t.schedules, { bulan: ['2027-01'], kuota: [] }).map((s) => s.departureDate),
    ).toEqual(['2027-01-09']);
    expect(matchingSchedules(t.schedules, { bulan: [], kuota: ['tersedia'] })).toHaveLength(1);
  });
});
