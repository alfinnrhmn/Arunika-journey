import { describe, expect, it } from 'vitest';
import {
  finalIncomeTax,
  formatPercent,
  parsePercent,
  vatIncluded,
} from '../../src/features/reports/tax';

describe('PPN dari harga yang sudah termasuk PPN', () => {
  it('memisahkan PPN 11% dari nilai termasuk PPN', () => {
    expect(vatIncluded(111_000, 1100)).toBe(11_000);
    expect(vatIncluded(1_110_000, 1100)).toBe(110_000);
    expect(vatIncluded(3_300_000, 1100)).toBe(327_027); // 327.027,03
    expect(vatIncluded(400_000, 1100)).toBe(39_640); // 39.639,64 dibulatkan
  });
  it('tarif 0 atau nilai 0 tidak menghasilkan PPN', () => {
    expect(vatIncluded(5_000_000, 0)).toBe(0);
    expect(vatIncluded(0, 1100)).toBe(0);
  });
  it('nilai negatif (koreksi) dibulatkan simetris, dan angka besar tidak kehilangan ketelitian', () => {
    expect(vatIncluded(-111_000, 1100)).toBe(-11_000);
    expect(vatIncluded(-400_000, 1100)).toBe(-39_640);
    // 9 triliun x 1100 melewati batas bilangan bulat aman jika dikali sebagai Number.
    expect(vatIncluded(9_000_000_000_000, 1100)).toBe(891_891_891_892);
  });
  it('PPN + dasar pengenaan selalu sama dengan nilai awal', () => {
    for (const v of [1, 99, 12_345, 987_654_321])
      expect(vatIncluded(v, 1100) + (v - vatIncluded(v, 1100))).toBe(v);
  });
});

describe('PPh final', () => {
  it('persentase dari pendapatan, dibulatkan', () => {
    expect(finalIncomeTax(4_054_054, 50)).toBe(20_270);
    expect(finalIncomeTax(1_000_000, 50)).toBe(5_000);
  });
  it('tidak pernah negatif dan nol bila tarif atau pendapatan nol', () => {
    expect(finalIncomeTax(-1_000_000, 50)).toBe(0);
    expect(finalIncomeTax(0, 50)).toBe(0);
    expect(finalIncomeTax(1_000_000, 0)).toBe(0);
  });
});

describe('tarif persen', () => {
  it('membaca isian pengguna', () => {
    expect(parsePercent('11')).toBe(1100);
    expect(parsePercent('0,5')).toBe(50);
    expect(parsePercent('0.25 %')).toBeNull();
    expect(parsePercent('0.25%')).toBe(25);
    expect(parsePercent('')).toBeNull();
    expect(parsePercent('-1')).toBeNull();
    expect(parsePercent('1,234')).toBeNull();
    expect(parsePercent('abc')).toBeNull();
  });
  it('menampilkan dengan koma Indonesia', () => {
    expect(formatPercent(1100)).toBe('11%');
    expect(formatPercent(50)).toBe('0,5%');
    expect(formatPercent(25)).toBe('0,25%');
    expect(formatPercent(0)).toBe('0%');
    expect(formatPercent(1150)).toBe('11,5%');
  });
});
