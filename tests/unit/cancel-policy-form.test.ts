import { describe, expect, it } from 'vitest';
import { parsePolicyForm } from '../../src/features/settings/cancel-policy';
import { refundPercentFor } from '../../src/features/booking/cancel-policy';

function form(rows: [string, string][]) {
  const f = new FormData();
  for (const [d, p] of rows) {
    f.append('dari', d);
    f.append('persen', p);
  }
  return f;
}

describe('parsePolicyForm', () => {
  it('menurunkan batas atas dari tingkat di atasnya, tanpa celah atau tumpang tindih', () => {
    const r = parsePolicyForm(
      form([
        ['0', '0'],
        ['14', '50'],
        ['30', '90'],
        ['7', '25'],
        ['', ''],
        ['', ''],
      ]),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tiers).toEqual([
      { fromDays: 30, toDays: null, refundPercent: 90 },
      { fromDays: 14, toDays: 29, refundPercent: 50 },
      { fromDays: 7, toDays: 13, refundPercent: 25 },
      { fromDays: 0, toDays: 6, refundPercent: 0 },
    ]);
    // Setiap hari 0..60 jatuh tepat di satu tingkat dan persennya mengikuti aturan.
    for (let d = 0; d <= 60; d++) {
      const hits = r.tiers.filter((t) => d >= t.fromDays && (t.toDays === null || d <= t.toDays));
      expect(hits).toHaveLength(1);
      expect(refundPercentFor(r.tiers, d)).toBe(hits[0]!.refundPercent);
    }
  });

  it('menolak tanpa tingkat 0 hari, kosong, hari ganda, angka tidak sah, dan refund yang naik mendekati berangkat', () => {
    const msg = (rows: [string, string][]) => {
      const r = parsePolicyForm(form(rows));
      expect(r.ok).toBe(false);
      return r.ok ? null : r.errors;
    };
    expect(msg([['', '']])?.form).toMatch(/minimal satu/);
    expect(
      msg([
        ['7', '25'],
        ['30', '90'],
      ])?.form,
    ).toMatch(/0 hari/);
    expect(
      msg([
        ['0', '0'],
        ['0', '10'],
      ])?.rows?.[1],
    ).toMatch(/sudah dipakai/);
    expect(msg([['0', '101']])?.rows?.[0]).toMatch(/0 sampai 100/);
    expect(msg([['-1', '10']])?.rows?.[0]).toMatch(/Hari/);
    expect(msg([['0', '1.5']])?.rows?.[0]).toMatch(/Persen/);
    expect(msg([['400', '10']])?.rows?.[0]).toMatch(/Hari/);
    // H-0 dapat 50% tetapi H-30 hanya 10%: tidak masuk akal.
    expect(
      msg([
        ['0', '50'],
        ['30', '10'],
      ])?.rows?.[1],
    ).toMatch(/tidak boleh lebih kecil/);
  });

  it('boleh satu tingkat saja (0 hari) dan membatasi jumlah baris', () => {
    const one = parsePolicyForm(form([['0', '100']]));
    expect(one.ok && one.tiers).toEqual([{ fromDays: 0, toDays: null, refundPercent: 100 }]);
    const many = parsePolicyForm(
      form(Array.from({ length: 9 }, (_, i) => [String(i), '0'] as [string, string])),
    );
    expect(many.rows.length).toBe(6);
  });
});
