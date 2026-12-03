/**
 * Pekerjaan berkala sekali jalan (cron di server, mis. tiap 15 menit; aman dijalankan tumpang tindih dan berulang):
 *
 *   npm run housekeeping
 *
 * Melepas hold yang kedaluwarsa, membuang draf lama, menandai proposal Private Trip yang kedaluwarsa, menyapu
 * pelunasan (lewat jatuh tempo, pengingat, selesai), memberi tahu waitlist "Beri tahu saya", lalu mengirim antrean email bila pengirim dikonfigurasi.
 * Fungsi yang sama dijalankan secara oportunistik saat halaman booking dimuat; skrip ini memastikan semuanya
 * tetap berjalan walau tidak ada pengunjung. Tidak mencetak data pelanggan.
 */
import { expireHolds, purgeExpiredDrafts, sweepBalances } from '../src/features/booking';
import { expireStaleProposals } from '../src/features/quotes/proposal';
import { notifyWaitlist } from '../src/features/waitlist';
import { closeDb, getDb } from '../src/server/db';
import { emailRuntime, processOutbox } from '../src/server/email';

try {
  const db = getDb();
  const holds = await expireHolds(db);
  const drafts = await purgeExpiredDrafts(db);
  const proposals = await expireStaleProposals(db);
  const balances = await sweepBalances(db);
  const waitlist = await notifyWaitlist(db);
  console.log(
    `Hold dilepas: ${JSON.stringify(holds)}; draf dibuang: ${JSON.stringify(drafts)}; proposal kedaluwarsa: ${JSON.stringify(proposals)}`,
  );
  console.log(`Waitlist diberi tahu: ${waitlist.notified}.`);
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
