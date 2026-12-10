/**
 * Data DUMMY untuk dashboard (Reservasi, Pembayaran, Refund, Request Private Trip, Kotak Masuk, Ringkasan) UNTUK
 * PENGEMBANGAN. Semua bertanggal saat dijalankan; untuk menyegarkan, jalankan --hapus lalu jalankan lagi.
 * Jalankan: npm run db:seed:dashboard        (menambah data)
 *           npm run db:seed:dashboard -- --hapus   (menghapus data dummy ini saja)
 *
 * Syarat: trip dan jadwal sudah ada (npm run db:seed). Semua data dibuat lewat fungsi domain yang sama dengan
 * aplikasi (hold kuota atomik, kode ARJ/RQ lewat nextCode, audit, outbox), jadi konsisten, bukan baris palsu.
 * Pengecualian yang disengaja: status proposal_sent, revision_requested, dan approved pada permintaan
 * dibuat langsung (alur proposal dari dashboard belum ada), lengkap dengan baris proposal.
 *
 * Tanda pengenal: semua email pelanggan berakhiran @demo.arunika.test (domain .test tidak pernah terkirim).
 * Nama, nomor telepon (0812 0000 00xx), dan isinya fiktif. Dua staf dummy berstatus `disabled` tanpa sandi,
 * jadi tidak bisa masuk; hanya dipakai sebagai nama PIC dan pemverifikasi di riwayat.
 * Aman diulang: bila data dummy sudah ada, dilewati. Menolak berjalan di produksi atau database non-lokal.
 */
import { rm } from 'node:fs/promises';
import { and, asc, eq, gt, inArray, like, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { closeDb, getDb } from '../src/server/db';
import {
  bookings,
  contactMessages,
  media,
  payments,
  proposals,
  quoteRequests,
  refunds,
  settings,
  tripSchedules,
  trips,
  users,
} from '../src/server/db/schema';
import {
  approvePayment,
  cancelBooking,
  createDraft,
  expireHolds,
  rejectPayment,
  saveDetails,
  startPayment,
  submitProof,
} from '../src/features/booking';
import {
  claimRequest,
  declineRequest,
  parseRequestInput,
  startWork,
  submitQuoteRequest,
} from '../src/features/quotes';
import { CONTACT_TOPICS, parseContactInput, submitContactMessage } from '../src/features/contact';
import { privateStorage } from '../src/server/storage';

const DOMAIN = 'demo.arunika.test';
const LIKE = `%@${DOMAIN}`;

const url = process.env.DATABASE_URL ?? '';
const host = (() => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
})();
if (
  process.env.NODE_ENV === 'production' ||
  !['localhost', '127.0.0.1', 'postgres'].includes(host)
) {
  console.error(
    `Seed ditolak: hanya untuk database lokal (host sekarang: "${host || 'tidak diatur'}").`,
  );
  process.exit(1);
}

const db = getDb();
const storage = privateStorage();

// ------------------------------------------------------------------------------------------------
// Hapus
// ------------------------------------------------------------------------------------------------
async function wipe() {
  const demoBookings = await db
    .select({
      id: bookings.id,
      code: bookings.code,
      status: bookings.status,
      seats: bookings.seatCount,
      scheduleId: bookings.scheduleId,
    })
    .from(bookings)
    .where(like(bookings.contactEmail, LIKE));
  const holding = new Set(['pending_payment', 'confirmed', 'completed', 'needs_attention']);

  await db.transaction(async (tx) => {
    for (const b of demoBookings) {
      // Kembalikan kursi yang masih tertahan (booking expired/cancelled sudah melepasnya).
      if (b.scheduleId && holding.has(b.status)) {
        await tx
          .update(tripSchedules)
          .set({ seatsTaken: sql`greatest(${tripSchedules.seatsTaken} - ${b.seats}, 0)` })
          .where(eq(tripSchedules.id, b.scheduleId));
      }
    }
    const ids = demoBookings.map((b) => b.id);
    if (ids.length > 0) {
      await tx
        .delete(refunds)
        .where(
          inArray(
            refunds.paymentId,
            tx.select({ id: payments.id }).from(payments).where(inArray(payments.bookingId, ids)),
          ),
        );
      await tx.delete(payments).where(inArray(payments.bookingId, ids));
      await tx.delete(bookings).where(inArray(bookings.id, ids)); // peserta ikut terhapus (cascade)
    }
    for (const b of demoBookings) {
      await tx.delete(media).where(like(media.storageKey, `proofs/${b.code}/%`));
    }
    const reqs = await tx
      .select({ id: quoteRequests.id })
      .from(quoteRequests)
      .where(like(quoteRequests.contactEmail, LIKE));
    const reqIds = reqs.map((r) => r.id);
    if (reqIds.length > 0) {
      await tx.delete(proposals).where(inArray(proposals.quoteRequestId, reqIds));
      await tx.delete(quoteRequests).where(inArray(quoteRequests.id, reqIds));
    }
    await tx.delete(contactMessages).where(like(contactMessages.email, LIKE));
    await tx.execute(sql`delete from outbox where to_address like ${LIKE}`);
  });
  for (const b of demoBookings) {
    await rm(`${process.env.UPLOAD_DIR ?? './uploads'}/proofs/${b.code}`, {
      recursive: true,
      force: true,
    });
  }
  console.log(
    `Dihapus: ${demoBookings.length} booking dummy, permintaan dummy, dan pesan dummy. Staf dummy (disabled) dibiarkan karena log audit merujuknya.`,
  );
}

// ------------------------------------------------------------------------------------------------
// Tambah
// ------------------------------------------------------------------------------------------------
async function ensureStaff(email: string, name: string) {
  await db
    .insert(users)
    .values({ email, name, role: 'admin_ops', status: 'disabled', emailVerified: true })
    .onConflictDoNothing({ target: users.email });
  const [row] = await db.select().from(users).where(eq(users.email, email));
  return row!;
}

async function proofImage() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="200"><rect width="100%" height="100%" fill="#f7f6f2"/><rect x="12" y="12" width="336" height="176" fill="none" stroke="#2b2623" stroke-width="2" stroke-dasharray="6 4"/><text x="28" y="70" font-family="sans-serif" font-size="20" font-weight="700" fill="#2b2623">BUKTI TRANSFER (CONTOH)</text><text x="28" y="108" font-family="sans-serif" font-size="14" fill="#5a524c">Gambar dummy untuk pengembangan.</text><text x="28" y="132" font-family="sans-serif" font-size="14" fill="#5a524c">Bukan transaksi sungguhan.</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

const PEOPLE = [
  ['Nadia Pratiwi', 'nadia.pratiwi'],
  ['Bima Santoso', 'bima.santoso'],
  ['Citra Lestari', 'citra.lestari'],
  ['Dimas Hartono', 'dimas.hartono'],
  ['Eka Wulandari', 'eka.wulandari'],
  ['Farhan Maulana', 'farhan.maulana'],
  ['Gita Anjani', 'gita.anjani'],
  ['Hendra Wijaya', 'hendra.wijaya'],
  ['Intan Permata', 'intan.permata'],
  ['Joko Prasetyo', 'joko.prasetyo'],
  ['Kirana Dewi', 'kirana.dewi'],
  ['Laras Ayuningtyas', 'laras.ayuningtyas'],
  ['Mahesa Putra', 'mahesa.putra'],
  ['Nilam Safitri', 'nilam.safitri'],
  ['Oka Wirawan', 'oka.wirawan'],
  ['Putri Handayani', 'putri.handayani'],
  ['Raka Aditya', 'raka.aditya'],
  ['Salsa Maharani', 'salsa.maharani'],
] as const;
const FILLER = ['Rani', 'Teguh', 'Wulan', 'Yoga', 'Zahra', 'Arif', 'Bunga', 'Cahya'];
let personIdx = 0;
const nextPerson = () => {
  const [name, slug] = PEOPLE[personIdx % PEOPLE.length]!;
  const n = personIdx;
  personIdx += 1;
  return {
    name,
    email: `${slug}@${DOMAIN}`,
    phone: `0812 0000 00${String(10 + n).padStart(2, '0')}`,
  };
};

async function seedBookings(reza: string, dewi: string) {
  const existing = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(like(bookings.contactEmail, LIKE))
    .limit(1);
  if (existing.length > 0) {
    console.log('Booking dummy sudah ada, dilewati (pakai --hapus untuk mengulang).');
    return;
  }
  const schedules = await db
    .select({
      id: tripSchedules.id,
      cap: tripSchedules.capacity,
      taken: tripSchedules.seatsTaken,
    })
    .from(tripSchedules)
    .innerJoin(trips, eq(trips.id, tripSchedules.tripId))
    .where(
      and(
        eq(trips.status, 'published'),
        eq(tripSchedules.status, 'open'),
        gt(tripSchedules.departureDate, new Date().toISOString().slice(0, 10)),
      ),
    )
    .orderBy(asc(tripSchedules.departureDate));
  const roomy = schedules.filter((s) => s.cap - s.taken >= 5);
  if (roomy.length < 3) {
    console.error(
      'Butuh minimal 3 jadwal terbuka dengan kursi lega. Jalankan npm run db:seed dulu.',
    );
    process.exit(1);
  }
  const png = await proofImage();
  let n = 0;

  /** Satu booking lewat alur sungguhan: draf, data pemesan, mulai bayar (kursi ditahan). */
  async function start(party: { adults: number; children: number }) {
    const sched = roomy[n % roomy.length]!;
    n += 1;
    const who = nextPerson();
    const { token } = await createDraft(db, { scheduleId: sched.id, ...party });
    const kinds = [
      ...Array<'adult'>(party.adults).fill('adult'),
      ...Array<'child'>(party.children).fill('child'),
    ];
    const saved = await saveDetails(db, token, {
      contact: who,
      participants: kinds.map((kind, i) => ({
        fullName:
          i === 0 ? who.name : `${FILLER[(n + i) % FILLER.length]} ${who.name.split(' ')[1]}`,
        kind,
        specialNeeds: i === 1 && n % 3 === 0 ? 'Tidak makan seafood' : null,
      })),
      accepted: true,
    });
    if (!saved.ok) throw new Error(`draf tidak valid: ${JSON.stringify(saved.issues)}`);
    return startPayment(db, token);
  }
  const proof = (r: Awaited<ReturnType<typeof start>>) =>
    submitProof(db, storage, {
      code: r.booking.code,
      token: r.accessToken,
      data: png,
      mime: 'image/png',
    });

  // 1) Kedaluwarsa: hold dilewatkan lalu dilepas oleh pembersih resmi. Harus pertama, sebelum hold lain ada.
  const stale = await start({ adults: 2, children: 0 });
  await db
    .update(bookings)
    .set({ holdExpiresAt: new Date(Date.now() - 3600_000) })
    .where(eq(bookings.id, stale.booking.id));
  await expireHolds(db);

  // 2) Confirmed: bukti diunggah lalu disetujui.
  for (const party of [
    { adults: 2, children: 0 },
    { adults: 2, children: 1 },
    { adults: 4, children: 0 },
  ]) {
    const r = await start(party);
    await proof(r);
    await approvePayment(db, { paymentId: r.payment.id, actorId: reza });
  }

  // Dibatalkan setelah DP disetujui: refund menunggu keputusan Owner.
  const dropped = await start({ adults: 2, children: 0 });
  await proof(dropped);
  await approvePayment(db, { paymentId: dropped.payment.id, actorId: reza });
  await cancelBooking(db, {
    bookingId: dropped.booking.id,
    actorId: dewi,
    reason: 'Peserta berhalangan hadir',
  });

  // 3) Bukti ditolak (alasan tercatat; kursi dilepas).
  const rejected = await start({ adults: 2, children: 0 });
  await proof(rejected);
  await rejectPayment(db, {
    paymentId: rejected.payment.id,
    actorId: dewi,
    reason: 'Nominal transfer tidak sesuai tagihan DP. Mohon transfer ulang sesuai jumlah.',
  });

  // 4) Menunggu verifikasi (antrean Pembayaran).
  for (const party of [
    { adults: 2, children: 0 },
    { adults: 1, children: 0 },
    { adults: 3, children: 1 },
  ]) {
    await proof(await start(party));
  }

  // 5) Menunggu pembayaran, belum ada bukti (hold berjalan).
  await start({ adults: 2, children: 0 });
  await start({ adults: 2, children: 2 });

  console.log(
    'Booking dummy dibuat: 3 confirmed, 3 menunggu verifikasi, 2 menunggu bayar, 1 dibatalkan (refund menunggu), 1 ditolak, 1 kedaluwarsa.',
  );
}

const later = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

async function seedRequests(reza: string, dewi: string) {
  const existing = await db
    .select({ id: quoteRequests.id })
    .from(quoteRequests)
    .where(like(quoteRequests.contactEmail, LIKE))
    .limit(1);
  if (existing.length > 0) {
    console.log('Permintaan dummy sudah ada, dilewati (pakai --hapus untuk mengulang).');
    return;
  }
  const make = async (over: Record<string, unknown>) => {
    const who = nextPerson();
    const input = parseRequestInput({
      tujuan: ['Yogyakarta'],
      tanggal: later(45),
      fleksibel: false,
      durasi: '3',
      dewasa: 2,
      anak: 0,
      anggaran: 'belum-tahu',
      nama: who.name,
      email: who.email,
      email2: who.email,
      telepon: who.phone,
      sumber: 'pencarian',
      cerita: '',
      ...over,
    });
    return submitQuoteRequest(db, input, { ip: '203.0.113.20' });
  };

  // Pending Review (4): satu sudah punya PIC, satu tanpa tujuan.
  await make({
    tujuan: ['Yogyakarta'],
    dewasa: 2,
    anak: 2,
    cerita:
      'Liburan keluarga. Anak-anak berusia 6 dan 9 tahun, kami ingin itinerary yang tidak terlalu padat.',
  });
  await make({
    tujuan: ['Bromo', 'Malang'],
    dewasa: 6,
    tanggal: later(70),
    fleksibel: true,
    durasi: '2',
    sumber: 'sosial-media',
    cerita: 'Rombongan kantor, ingin melihat sunrise dan makan malam bersama.',
  });
  await make({
    tujuan: [],
    dewasa: 2,
    durasi: '4',
    tanggal: later(100),
    fleksibel: true,
    anggaran: 'kisaran-2',
    cerita: 'Belum tahu mau ke mana, ingin suasana tenang dan alam. Mohon saran.',
  });
  const claimed = await make({
    tujuan: ['Dieng'],
    dewasa: 3,
    sumber: 'rekomendasi',
    tanggal: later(30),
  });
  await claimRequest(db, { id: claimed.id, actorId: reza, role: 'admin_ops' });

  // Menyusun proposal (3): lewat aksi dashboard sungguhan.
  for (const [by, over] of [
    [
      dewi,
      {
        tujuan: ['Karimunjawa'],
        dewasa: 4,
        durasi: '4',
        anggaran: 'kisaran-3',
        tanggal: later(60),
        cerita: 'Ingin snorkeling dan menginap di penginapan sederhana dekat pantai.',
      },
    ],
    [
      dewi,
      {
        tujuan: ['Yogyakarta'],
        dewasa: 2,
        durasi: '3',
        cerita: 'Perjalanan bulan madu, ingin yang romantis dan privat.',
        tanggal: later(55),
      },
    ],
    [
      reza,
      {
        tujuan: ['Ijen', 'Banyuwangi'],
        dewasa: 5,
        durasi: '3',
        tanggal: later(80),
        fleksibel: true,
        anggaran: 'kisaran-1',
      },
    ],
  ] as const) {
    const r = await make({ ...over });
    await startWork(db, { id: r.id, actorId: by, role: 'admin_ops' });
  }

  // Proposal terkirim, revisi diminta, disetujui: dibuat langsung (alur proposal dashboard belum ada).
  const sent = await make({ tujuan: ['Bromo'], dewasa: 5, durasi: '2', tanggal: later(40) });
  const revisi = await make({
    tujuan: ['Dieng', 'Wonosobo'],
    dewasa: 4,
    anak: 1,
    durasi: '3',
    tanggal: later(50),
  });
  const approved = await make({
    tujuan: ['Karimunjawa'],
    dewasa: 6,
    durasi: '4',
    tanggal: later(65),
    anggaran: 'kisaran-3',
  });
  const give = async (
    id: string,
    by: string,
    status: 'proposal_sent' | 'revision_requested' | 'approved',
    price: number,
  ) => {
    await db.update(quoteRequests).set({ status, assignedTo: by }).where(eq(quoteRequests.id, id));
    const done = status === 'approved';
    await db.insert(proposals).values({
      quoteRequestId: id,
      version: 1,
      status: done ? 'approved' : status === 'revision_requested' ? 'rejected' : 'sent',
      // Isi contoh agar proposal terbaca lengkap bila dibuka pelanggan (lewat Cek Status, yang menerbitkan token).
      itinerary: [
        {
          dayNo: 1,
          date: '',
          title: 'Kedatangan dan jalan santai',
          items: [
            {
              time: '08.00',
              title: 'Penjemputan',
              detail: 'Kendaraan privat menunggu di titik jemput.',
            },
            { time: '12.30', title: 'Makan siang', detail: 'Restoran keluarga, menu ramah anak.' },
          ],
        },
        {
          dayNo: 2,
          date: '',
          title: 'Sunrise dan pulang',
          items: [
            { time: '03.30', title: 'Berangkat melihat sunrise', detail: 'Membawa jaket tebal.' },
            { time: '10.00', title: 'Check-out dan antar pulang', detail: '' },
          ],
        },
      ],
      inclusions: [
        { kind: 'included', text: 'Kendaraan privat, pengemudi, dan BBM' },
        { kind: 'included', text: 'Akomodasi sesuai itinerary' },
        { kind: 'excluded', text: 'Tiket transportasi menuju titik awal' },
      ],
      content: {
        title: 'Proposal perjalanan contoh untuk',
        titleEm: 'Anda',
        destinationNote: 'Data dummy untuk pengembangan.',
        paceNote: 'Santai, tidak terburu-buru.',
        stays: [],
        priceLines: [],
        priceBasis: 'per rombongan',
        customerNote: 'Ini proposal dummy. Tidak ada harga atau layanan sungguhan.',
        settlementNote: 'Pelunasan H-7 sebelum berangkat',
      },
      priceTotal: price,
      validUntil: new Date(Date.now() + 7 * 86_400_000),
      sentAt: new Date(Date.now() - 86_400_000),
      revisionNote:
        status === 'revision_requested'
          ? 'Mohon tambahkan opsi penginapan yang lebih dekat ke pusat kota.'
          : null,
      approvedAt: done ? new Date() : null,
      approvedIp: done ? '203.0.113.10' : null,
    });
  };
  await give(sent.id, dewi, 'proposal_sent', 21_500_000);
  await give(revisi.id, reza, 'revision_requested', 18_900_000);
  await give(approved.id, reza, 'approved', 26_400_000);

  // Ditutup.
  const closed = await make({
    tujuan: ['Ubud'],
    dewasa: 2,
    anggaran: 'kisaran-1',
    tanggal: later(35),
  });
  await declineRequest(db, {
    id: closed.id,
    actorId: dewi,
    reason: 'Tanggal yang diminta sudah penuh dan pelanggan tidak bersedia mengubah jadwal.',
  });

  console.log(
    'Permintaan dummy dibuat: 4 Pending Review (1 ber-PIC), 3 Menyusun proposal, 1 terkirim, 1 revisi, 1 disetujui, 1 ditutup.',
  );
}

async function seedMessages() {
  const existing = await db
    .select({ id: contactMessages.id })
    .from(contactMessages)
    .where(like(contactMessages.email, LIKE))
    .limit(1);
  if (existing.length > 0) {
    console.log('Pesan dummy sudah ada, dilewati (pakai --hapus untuk mengulang).');
    return;
  }
  for (const pesan of [
    'Halo, apakah Open Trip Bromo bisa dijemput dari stasiun Malang? Kami berdua.',
    'Saya ingin tanya cara pelunasan untuk reservasi bulan depan. Terima kasih.',
    'Apakah anak usia 5 tahun boleh ikut trip Dieng, dan berapa harganya?',
  ]) {
    const who = nextPerson();
    await submitContactMessage(
      db,
      parseContactInput({
        topik: CONTACT_TOPICS[0],
        nama: who.name,
        email: who.email,
        whatsapp: '',
        kode: '',
        pesan,
      }),
      { ip: '203.0.113.21' },
    );
  }
  console.log('Pesan dummy dibuat: 3 di Kotak Masuk.');
}

async function seedSettings() {
  const [row] = await db.select().from(settings).where(eq(settings.key, 'manual_accounts'));
  const empty = !row || !Array.isArray(row.value) || row.value.length === 0;
  if (!empty) return;
  const value = [
    { bank: 'Bank Contoh', number: '0000 0000 00', holder: 'Arunika Journey (contoh)' },
  ];
  await db
    .insert(settings)
    .values({ key: 'manual_accounts', value })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
  console.log('Rekening transfer contoh diisi (Bank Contoh); ganti di Pengaturan > Booking.');
}

try {
  if (process.argv.includes('--hapus')) {
    await wipe();
  } else {
    const dewi = await ensureStaff(`dewi.kartika@${DOMAIN}`, 'Dewi Kartika (demo)');
    const reza = await ensureStaff(`reza.pratama@${DOMAIN}`, 'Reza Pratama (demo)');
    await seedSettings();
    await seedBookings(reza.id, dewi.id);
    await seedRequests(reza.id, dewi.id);
    await seedMessages();
    console.log('Selesai. Buka /dashboard (login sebagai Owner buatan Anda).');
  }
} finally {
  await closeDb();
}
