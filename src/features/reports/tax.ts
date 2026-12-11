import { inArray, sql } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { settings } from '../../server/db/schema';

/**
 * Perhitungan pajak untuk laporan laba rugi. Semua dalam Rupiah bulat; tarif disimpan sebagai basis poin
 * (1 bps = 0,01%), jadi 11% = 1100 dan 0,5% = 50. Tarif adalah ASUMSI yang diatur Owner dan sebaiknya
 * dikonfirmasi ke konsultan pajak; laporan ini bukan pengganti SPT atau pembukuan resmi.
 *
 * - PPN: semua harga jual sudah TERMASUK PPN (aturan proyek). PPN keluaran = bagian PPN dari penjualan bersih:
 *   nilai x tarif / (100% + tarif). Tarif 0 = usaha belum PKP: tidak ada pemisahan PPN, dan PPN pada biaya tidak
 *   dikreditkan (ikut menjadi biaya).
 * - PPh final: persentase dari pendapatan usaha (penjualan bersih tanpa PPN), mis. 0,5% untuk UMKM. Tarif 0 = tidak dihitung.
 */
export interface TaxSettings {
  /** Tarif PPN efektif, basis poin. Bawaan 1100 (11%). */
  ppnBps: number;
  /** Tarif PPh final atas pendapatan usaha, basis poin. Bawaan 50 (0,5%). */
  pphFinalBps: number;
}

export const DEFAULT_TAX: TaxSettings = { ppnBps: 1100, pphFinalBps: 50 };
export const MAX_PPN_BPS = 2000;
export const MAX_PPH_BPS = 1000;
const KEYS = { ppnBps: 'tax_ppn_bps', pphFinalBps: 'tax_pph_final_bps' } as const;

/** Pembagian dengan pembulatan ke bilangan bulat terdekat (setengah ke atas); aman untuk nilai negatif. */
function divRound(numerator: bigint, denominator: bigint): number {
  const neg = numerator < 0n;
  const n = neg ? -numerator : numerator;
  const q = (n + denominator / 2n) / denominator;
  return Number(neg ? -q : q);
}

/** Bagian PPN yang terkandung dalam nilai yang sudah termasuk PPN. */
export function vatIncluded(inclusive: number, ppnBps: number): number {
  if (ppnBps <= 0 || inclusive === 0) return 0;
  return divRound(BigInt(inclusive) * BigInt(ppnBps), 10000n + BigInt(ppnBps));
}

/** PPh final: persentase dari pendapatan usaha; tidak pernah negatif (rugi atau retur besar tidak menghasilkan pajak). */
export function finalIncomeTax(revenue: number, pphBps: number): number {
  if (pphBps <= 0 || revenue <= 0) return 0;
  return divRound(BigInt(revenue) * BigInt(pphBps), 10000n);
}

/** "11", "11,5", "0.5" (maksimal 2 desimal) -> basis poin; selain itu null. */
export function parsePercent(raw: string): number | null {
  const s = raw.trim().replace(/%$/, '').replace(',', '.');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}

/** 1100 -> "11%", 50 -> "0,5%", 25 -> "0,25%" (tanpa Intl, sama di semua lingkungan). */
export function formatPercent(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = bps % 100;
  if (frac === 0) return `${whole}%`;
  const digits = String(frac).padStart(2, '0').replace(/0$/, '');
  return `${whole},${digits}%`;
}

export async function getTaxSettings(db: Executor): Promise<TaxSettings> {
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(inArray(settings.key, Object.values(KEYS)));
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const read = (key: string, fallback: number, max: number) => {
    const v = byKey.get(key);
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : fallback;
  };
  return {
    ppnBps: read(KEYS.ppnBps, DEFAULT_TAX.ppnBps, MAX_PPN_BPS),
    pphFinalBps: read(KEYS.pphFinalBps, DEFAULT_TAX.pphFinalBps, MAX_PPH_BPS),
  };
}

export type TaxError = 'ppn' | 'pph';

/** Menyimpan tarif (Owner, izin dicek pemanggil). Berubah = satu transaksi dengan catatan audit sebelum/sesudah. */
export async function saveTaxSettings(
  db: ReturnType<typeof getDb>,
  input: { actorId: string; ppn: string; pph: string },
): Promise<{ ok: true; changed: boolean } | { ok: false; error: TaxError }> {
  const ppnBps = parsePercent(input.ppn);
  if (ppnBps === null || ppnBps > MAX_PPN_BPS) return { ok: false, error: 'ppn' };
  const pphBps = parsePercent(input.pph);
  if (pphBps === null || pphBps > MAX_PPH_BPS) return { ok: false, error: 'pph' };

  return db.transaction(async (tx) => {
    const before = await getTaxSettings(tx);
    if (before.ppnBps === ppnBps && before.pphFinalBps === pphBps) {
      return { ok: true as const, changed: false };
    }
    const now = new Date();
    for (const [key, value] of [
      [KEYS.ppnBps, ppnBps],
      [KEYS.pphFinalBps, pphBps],
    ] as const) {
      await tx
        .insert(settings)
        .values({ key, value, updatedBy: input.actorId, updatedAt: now })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value: sql`excluded.value`, updatedBy: input.actorId, updatedAt: now },
        });
    }
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'settings.updated',
      entity: 'settings',
      entityId: 'pajak-laporan',
      before: { ppn: formatPercent(before.ppnBps), pphFinal: formatPercent(before.pphFinalBps) },
      after: { ppn: formatPercent(ppnBps), pphFinal: formatPercent(pphBps) },
    });
    return { ok: true as const, changed: true };
  });
}
