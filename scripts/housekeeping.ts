/**
 * Pekerjaan berkala sekali jalan (cron di server, mis. tiap 15 menit; aman dijalankan tumpang tindih dan berulang):
 *
 *   npm run housekeeping
 *
 * Melepas hold yang kedaluwarsa, membuang draf lama, menandai proposal Private Trip yang kedaluwarsa, menyapu
 * pelunasan (lewat jatuh tempo, pengingat, selesai), membatalkan booking yang pelunasannya lewat masa tenggang, memberi
 * tahu waitlist "Beri tahu saya", mengirim tautan ulasan untuk perjalanan yang baru selesai, menghapus permintaan
 * akses staf yang lama, lalu mengirim antrean email bila pengirim dikonfigurasi.
 * Fungsi yang sama dijalankan secara oportunistik saat halaman booking dimuat; skrip ini memastikan semuanya
 * tetap berjalan walau tidak ada pengunjung. Tidak mencetak data pelanggan.
 */
import { expireHolds, purgeExpiredDrafts, sweepBalances } from '../src/features/booking';
import { sweepOverdueCancellations } from '../src/features/booking/cancel';
import { inviteReviews } from '../src/features/reviews';
import { expireStaleProposals } from '../src/features/quotes/proposal';
import { purgeOldAccessRequests } from '../src/features/staff/access';
import { notifyWaitlist } from '../src/features/waitlist';
import { closeDb, getDb } from '../src/server/db';
import { emailRuntime, processOutbox } from '../src/server/email';

try {
  const db = getDb();
  const holds = await expireHolds(db);
  const drafts = await purgeExpiredDrafts(db);
  const proposals = await expireStaleProposals(db);
  const balances = await sweepBalances(db);
  const overdueCancelled = await sweepOverdueCancellations(db);
  const waitlist = await notifyWaitlist(db);
  const reviews = await inviteReviews(db);
  const access = await purgeOldAccessRequests(db);
  console.log(
    `Hold dilepas: ${JSON.stringify(holds)}; draf dibuang: ${JSON.stringify(drafts)}; proposal kedaluwarsa: ${JSON.stringify(proposals)}`,
  );
  console.log(`Waitlist diberi tahu: ${waitlist.notified}. Undangan ulasan: ${reviews.invited}.`);
  console.log(`Batal otomatis (pelunasan lewat tenggang): ${overdueCancelled}.`);
  console.log(
    `Permintaan akses dihapus: menunggu ${access.pending}, sudah diputuskan ${access.decided}.`,
  );
  console.log(
    `Pelunasan: lewat tempo ${balances.overdue}, pengingat ${balances.reminded}, selesai ${balances.completed}.`,
  );
  const mail = emailRuntime();
  if (mail) {
    const r = await processOutbox(db, { ...mail, batch: 200 });
    console.log(
      `Email (${mail.transport.name}): terkirim ${r.sent}, diulang ${r.retried}, gagal ${r.failed}.`,
    );
  } else {
    console.log('Email: pengirim belum dikonfigurasi, antrean dibiarkan menunggu.');
  }
} finally {
  await closeDb();
}
