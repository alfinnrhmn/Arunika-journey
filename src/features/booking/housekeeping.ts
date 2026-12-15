import { getDb } from '../../server/db';
import { emailRuntime, processOutbox } from '../../server/email';
import { expireStaleProposals } from '../quotes/proposal';
import { sweepBalances } from './balance';
import { sweepOverdueCancellations } from './cancel';
import { expireHolds } from './expire';
import { purgeExpiredDrafts } from './draft';
import { purgeLookupFailures } from './status';
import { notifyWaitlist } from '../waitlist';
import { inviteReviews } from '../reviews';
import { purgeOldAccessRequests } from '../staff/access';

/**
 * Pelepasan hold, pembuangan draf kedaluwarsa, penandaan proposal Private Trip kedaluwarsa, penyapuan pelunasan,
 * pemberitahuan waitlist, dan pengiriman email antrean secara OPORTUNISTIK: dipanggil saat halaman booking atau
 * detail trip dimuat, paling sering sekali per `intervalMs` per proses. Ini menjaga kursi tidak bocor walau
 * worker terjadwal (pg-boss) belum berjalan; saat worker ada, ia tetap boleh memanggil `expireHolds` sendiri
 * karena fungsinya idempotent dan aman paralel. Kegagalan di sini tidak boleh mengganggu halaman.
 */
let lastRun = 0;
let running: Promise<void> | null = null;

export function maybeHousekeep(intervalMs = 30_000): void {
  const now = Date.now();
  if (running || now - lastRun < intervalMs) return;
  lastRun = now;
  running = (async () => {
    try {
      const db = getDb();
      await expireHolds(db);
      await purgeExpiredDrafts(db);
      // Permintaan Private Trip yang proposalnya lewat masa berlaku tanpa keputusan menjadi Kedaluwarsa.
      await expireStaleProposals(db);
      // Pelunasan: tandai lewat jatuh tempo, kirim pengingat, dan selesaikan perjalanan yang sudah berakhir.
      await sweepBalances(db);
      // Pelunasan tidak masuk sampai batas + masa tenggang: dibatalkan, refund menurut kebijakan (menunggu Owner).
      await sweepOverdueCancellations(db);
      // Waitlist "Beri tahu saya": pendaftar diberi tahu sekali saat paketnya punya jadwal yang bisa dipesan.
      await notifyWaitlist(db);
      // Tautan ulasan: sekali per booking Selesai yang perjalanannya baru berakhir.
      await inviteReviews(db);
      // Permintaan akses staf yang lama (menunggu > 30 hari, diputuskan > 90 hari) dihapus.
      await purgeOldAccessRequests(db);
      // Hitungan percobaan Cek Status yang gagal dan jendelanya sudah lewat.
      await purgeLookupFailures(db);
      // Email dari antrean outbox (bila pengirim dikonfigurasi; produksi tanpa kunci membiarkannya menunggu).
      const mail = emailRuntime();
      if (mail) await processOutbox(db, { ...mail, batch: 10 });
    } catch (e) {
      console.error('[booking] housekeeping gagal:', e instanceof Error ? e.message : e);
    } finally {
      running = null;
    }
  })();
}
