import { describe, expect, it } from 'vitest';
import {
  DATE_FIELDS,
  displayToIso,
  displayToIsoLocal,
  displayToIsoMonth,
  isoLocalToDisplay,
  isoMonthToDisplay,
  isoToDisplay,
  maskDisplay,
  maskDisplayDateTime,
  maskDisplayMonth,
} from '../../src/lib/date-input';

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

describe('format tanggal + jam dan bulan', () => {
  it('tanggal dan jam: ISO <-> dd/mm/yyyy hh:mm, jam harus 00:00-23:59', () => {
    expect(isoLocalToDisplay('2026-12-25T08:30')).toBe('25/12/2026 08:30');
    expect(isoLocalToDisplay('')).toBe('');
    expect(displayToIsoLocal('25/12/2026 08:30')).toBe('2026-12-25T08:30');
    expect(displayToIsoLocal('25/12/2026 24:00')).toBeNull();
    expect(displayToIsoLocal('25/12/2026 08:60')).toBeNull();
    expect(displayToIsoLocal('31/02/2026 08:30')).toBeNull();
    expect(displayToIsoLocal('25/12/2026')).toBeNull();
  });

  it('topeng tanggal + jam menyisipkan garis miring, spasi, dan titik dua', () => {
    expect(maskDisplayDateTime('2512')).toBe('25/12');
    expect(maskDisplayDateTime('25122026')).toBe('25/12/2026');
    expect(maskDisplayDateTime('251220260')).toBe('25/12/2026 0');
    expect(maskDisplayDateTime('2512202608')).toBe('25/12/2026 08');
    expect(maskDisplayDateTime('25/12/2026 08:3')).toBe('25/12/2026 08:3');
    expect(maskDisplayDateTime('2512202608301234')).toBe('25/12/2026 08:30');
  });

  it('bulan: ISO <-> mm/yyyy dan topengnya', () => {
    expect(isoMonthToDisplay('2026-12')).toBe('12/2026');
    expect(isoMonthToDisplay('')).toBe('');
    expect(displayToIsoMonth('12/2026')).toBe('2026-12');
    expect(displayToIsoMonth('13/2026')).toBeNull();
    expect(displayToIsoMonth('00/2026')).toBeNull();
    expect(displayToIsoMonth('1/2026')).toBeNull();
    expect(maskDisplayMonth('122026')).toBe('12/2026');
    expect(maskDisplayMonth('1')).toBe('1');
  });

  it('tabel jenis kolom memetakan ketiga jenis', () => {
    expect(Object.keys(DATE_FIELDS)).toEqual(['date', 'datetime-local', 'month']);
    expect(DATE_FIELDS['datetime-local'].toIso('01/01/2030 09:05')).toBe('2030-01-01T09:05');
    expect(DATE_FIELDS.month.placeholder).toBe('mm/yyyy');
  });
});
