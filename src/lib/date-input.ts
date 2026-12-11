// Format tanggal kolom isian (dd/mm/yyyy, dd/mm/yyyy hh:mm, mm/yyyy <-> nilai ISO). Murni, dipakai skrip tanggal-input.

const DISPLAY = /^(\d{2})\/(\d{2})\/(\d{4})$/;

/** "2026-12-09" -> "09/12/2026"; nilai kosong atau tidak sah -> "". */
export function isoToDisplay(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

/** "09/12/2026" -> "2026-12-09" bila tanggal kalender yang nyata (31/02 ditolak); selain itu null. */
export function displayToIso(text: string): string | null {
  const m = DISPLAY.exec(text);
  if (!m) return null;
  const [, dd, mm, yyyy] = m;
  const d = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd)));
  const real =
    d.getUTCFullYear() === Number(yyyy) &&
    d.getUTCMonth() === Number(mm) - 1 &&
    d.getUTCDate() === Number(dd);
  return real ? `${yyyy}-${mm}-${dd}` : null;
}

/** Hanya angka, disisipi garis miring otomatis: "0912" -> "09/12", "09122026" -> "09/12/2026". */
export function maskDisplay(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 8);
  const parts = [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4, 8)].filter(Boolean);
  return parts.join('/');
}

// ---- Tanggal + jam (type="datetime-local") dan bulan (type="month") ----

/** "2026-12-25T08:30" -> "25/12/2026 08:30"; nilai kosong atau tidak sah -> "". */
export function isoLocalToDisplay(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}` : '';
}

/** "25/12/2026 08:30" -> "2026-12-25T08:30" bila tanggal nyata dan jam 00:00-23:59; selain itu null. */
export function displayToIsoLocal(text: string): string | null {
  const m = /^(\d{2}\/\d{2}\/\d{4}) (\d{2}):(\d{2})$/.exec(text);
  if (!m) return null;
  const day = displayToIso(m[1]!);
  if (!day || Number(m[2]) > 23 || Number(m[3]) > 59) return null;
  return `${day}T${m[2]}:${m[3]}`;
}

/** Angka saja dengan pemisah otomatis: "251220260830" -> "25/12/2026 08:30". */
export function maskDisplayDateTime(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 12);
  const date = maskDisplay(digits.slice(0, 8));
  const time = digits.slice(8);
  if (!time) return date;
  return `${date} ${time.slice(0, 2)}${time.length > 2 ? `:${time.slice(2)}` : ''}`;
}

/** "2026-12" -> "12/2026"; nilai kosong atau tidak sah -> "". */
export function isoMonthToDisplay(iso: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(iso);
  return m ? `${m[2]}/${m[1]}` : '';
}

/** "12/2026" -> "2026-12" untuk bulan 01-12; selain itu null. */
export function displayToIsoMonth(text: string): string | null {
  const m = /^(\d{2})\/(\d{4})$/.exec(text);
  if (!m || Number(m[1]) < 1 || Number(m[1]) > 12 || Number(m[2]) < 1000) return null;
  return `${m[2]}-${m[1]}`;
}

/** Angka saja dengan garis miring otomatis: "122026" -> "12/2026". */
export function maskDisplayMonth(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 6);
  return [digits.slice(0, 2), digits.slice(2)].filter(Boolean).join('/');
}

export type DateFieldKind = 'date' | 'datetime-local' | 'month';

/** Cara tiap jenis kolom tampil: contoh isian, panjang, dan konversi dua arah ke nilai ISO bawaan peramban. */
export const DATE_FIELDS: Record<
  DateFieldKind,
  {
    placeholder: string;
    maxLength: number;
    example: string;
    toDisplay: (iso: string) => string;
    toIso: (text: string) => string | null;
    mask: (raw: string) => string;
  }
> = {
  date: {
    placeholder: 'dd/mm/yyyy',
    maxLength: 10,
    example: 'dd/mm/yyyy',
    toDisplay: isoToDisplay,
    toIso: displayToIso,
    mask: maskDisplay,
  },
  'datetime-local': {
    placeholder: 'dd/mm/yyyy hh:mm',
    maxLength: 16,
    example: 'dd/mm/yyyy hh:mm (jam 24)',
    toDisplay: isoLocalToDisplay,
    toIso: displayToIsoLocal,
    mask: maskDisplayDateTime,
  },
  month: {
    placeholder: 'mm/yyyy',
    maxLength: 7,
    example: 'mm/yyyy',
    toDisplay: isoMonthToDisplay,
    toIso: displayToIsoMonth,
    mask: maskDisplayMonth,
  },
};
