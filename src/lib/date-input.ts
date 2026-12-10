// Format tanggal kolom isian dashboard (dd/mm/yyyy <-> yyyy-mm-dd). Murni, dipakai skrip dashboard-tanggal.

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
