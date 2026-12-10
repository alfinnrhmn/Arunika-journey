import { describe, expect, it } from 'vitest';
import { displayToIso, isoToDisplay, maskDisplay } from '../../src/lib/date-input';

describe('format tanggal kolom dashboard', () => {
  it('mengubah yyyy-mm-dd menjadi dd/mm/yyyy, kosong bila tidak sah', () => {
    expect(isoToDisplay('2026-12-09')).toBe('09/12/2026');
    expect(isoToDisplay('')).toBe('');
    expect(isoToDisplay('09/12/2026')).toBe('');
  });

  it('mengubah dd/mm/yyyy menjadi ISO hanya untuk tanggal kalender yang nyata', () => {
    expect(displayToIso('09/12/2026')).toBe('2026-12-09');
    expect(displayToIso('29/02/2028')).toBe('2028-02-29');
    expect(displayToIso('29/02/2027')).toBeNull();
    expect(displayToIso('31/04/2026')).toBeNull();
    expect(displayToIso('00/01/2026')).toBeNull();
    expect(displayToIso('12/13/2026')).toBeNull();
    expect(displayToIso('9/12/2026')).toBeNull();
    expect(displayToIso('')).toBeNull();
  });

  it('topeng hanya menyisakan angka dan menyisipkan garis miring', () => {
    expect(maskDisplay('0')).toBe('0');
    expect(maskDisplay('091')).toBe('09/1');
    expect(maskDisplay('0912')).toBe('09/12');
    expect(maskDisplay('09122026')).toBe('09/12/2026');
    expect(maskDisplay('09/12/2026')).toBe('09/12/2026');
    expect(maskDisplay('09-12-2026abc9')).toBe('09/12/2026');
    expect(maskDisplay('abc')).toBe('');
  });
});
