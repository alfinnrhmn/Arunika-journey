/**
 * Mengirim antrean email (`outbox`) sekali jalan. Berguna di server tanpa worker terjadwal (cron) atau untuk
 * mencoba ulang secara manual:
 *
 *   npm run outbox:send
 *
 * Butuh PUBLIC_SITE_URL dan pengirim di produksi: EMAIL_API_KEY + EMAIL_FROM, atau EMAIL_TRANSPORT=dummy. Tidak mencetak isi atau alamat email.
 */
import { closeDb, getDb } from '../src/server/db';
import { emailRuntime, processOutbox } from '../src/server/email';

try {
  const runtime = emailRuntime();
  if (!runtime) {
    console.error(
      'Pengirim email belum dikonfigurasi (EMAIL_API_KEY + EMAIL_FROM atau EMAIL_TRANSPORT=dummy, dan PUBLIC_SITE_URL).',
    );
    process.exitCode = 1;
  } else {
    const report = await processOutbox(getDb(), { ...runtime, batch: 200 });
    console.log(
      `Selesai (${runtime.transport.name}): terkirim ${report.sent}, diulang ${report.retried}, gagal ${report.failed}.`,
    );
  }
} finally {
  await closeDb();
}
