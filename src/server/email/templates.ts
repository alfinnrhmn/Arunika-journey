import { BUSINESS } from '../../content/business';
import { formatDateShort } from '../../lib/format';

/**
 * Isi email transaksional. Murni (tanpa I/O) supaya mudah diuji: `renderEmail(template, payload, siteUrl)`
 * mengembalikan subjek, teks, dan HTML, atau null bila template tidak dikenal.
 *
 * Aturan:
 *  - Semua nilai dari payload di-escape di HTML; teks polos tidak punya markup.
 *  - Tautan di payload HARUS berupa jalur relatif situs sendiri ("/pesanan/..."); selain itu dibuang, jadi payload
 *    yang salah tidak bisa mengarahkan pelanggan ke situs lain. Tautan bertoken hanya ada di payload sampai email
 *    terkirim (lihat sender.ts yang menghapusnya).
 *  - Tidak menjanjikan hal di luar aturan yang berlaku (jadwal pelunasan dan kebijakan batal dari domain booking).
 */
export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
  /** URL mutlak berhenti satu klik (RFC 8058) untuk header List-Unsubscribe; hanya email berlangganan. */
  unsubscribeUrl?: string;
}

type Payload = Record<string, unknown>;

const str = (v: unknown): string =>
  typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** "Sen, 23 Nov 2026 pukul 14.20 WIB" dari ISO; nilai yang bukan tanggal dikembalikan kosong. */
export function wibText(iso: unknown): string {
  const d = new Date(str(iso));
  if (Number.isNaN(d.getTime())) return '';
  const shifted = new Date(d.getTime() + 7 * 3_600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  const day = `${shifted.getUTCFullYear()}-${p(shifted.getUTCMonth() + 1)}-${p(shifted.getUTCDate())}`;
  return `${formatDateShort(day)} pukul ${p(shifted.getUTCHours())}.${p(shifted.getUTCMinutes())} WIB`;
}

/** Jalur relatif ("/x") menjadi URL penuh; selain itu (host lain, "//x", skema) dibuang. */
export function siteLink(siteUrl: string, path: unknown): string {
  const p = str(path);
  if (!p.startsWith('/') || p.startsWith('//') || p.includes('\\') || /[\s\u0000-\u001f]/.test(p)) {
    return '';
  }
  return `${siteUrl.replace(/\/+$/, '')}${p}`;
}

/**
 * URL berhenti satu klik dari jalur halaman berhenti (`/beri-tahu/berhenti?t=...`): token yang sama, endpoint
 * `/beri-tahu/satu-klik` yang menerima POST RFC 8058. Kosong bila jalurnya tidak dikenal.
 */
function oneClickLink(siteUrl: string, path: unknown): string | undefined {
  const p = str(path);
  const prefix = '/beri-tahu/berhenti?t=';
  if (!p.startsWith(prefix)) return undefined;
  const url = siteLink(siteUrl, `/beri-tahu/satu-klik?t=${p.slice(prefix.length)}`);
  return url || undefined;
}

interface Block {
  greeting: string;
  paragraphs: string[];
  /** Pasangan label-nilai (ditampilkan sebagai daftar). */
  facts?: [string, string][];
  action?: { label: string; url: string };
  closing?: string;
  /** Catatan kecil di bawah salam penutup dengan satu tautan (mis. berhenti berlangganan); dilewati bila url kosong. */
  footer?: { text: string; label: string; url: string };
}

function compose(subject: string, b: Block): RenderedEmail {
  const facts = (b.facts ?? []).filter(([, v]) => v);
  const footer = b.footer?.url ? b.footer : null;
  const text = [
    b.greeting,
    '',
    ...b.paragraphs.flatMap((p) => [p, '']),
    ...(facts.length ? [...facts.map(([k, v]) => `${k}: ${v}`), ''] : []),
    ...(b.action ? [`${b.action.label}: ${b.action.url}`, ''] : []),
    b.closing ?? 'Salam hangat,',
    'Tim Arunika Journey',
    ...(footer ? ['', '---', footer.text, `${footer.label}: ${footer.url}`] : []),
  ].join('\n');

  const e = escapeHtml;
  const html = `<!doctype html>
<html lang="id"><body style="margin:0;background:#f6f4f0;font-family:Arial,Helvetica,sans-serif;color:#2a2522">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;padding:32px">
<tr><td style="font-size:22px;padding-bottom:20px">Arunika Journey</td></tr>
<tr><td style="font-size:15px;line-height:24px">
<p style="margin:0 0 16px">${e(b.greeting)}</p>
${b.paragraphs.map((p) => `<p style="margin:0 0 16px">${e(p)}</p>`).join('\n')}
${
  facts.length
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;width:100%;border-top:1px solid #e6e1da">${facts
        .map(
          ([k, v]) =>
            `<tr><td style="padding:8px 0;border-bottom:1px solid #e6e1da;color:#6b625b;font-size:14px">${e(k)}</td><td align="right" style="padding:8px 0;border-bottom:1px solid #e6e1da;font-size:14px">${e(v)}</td></tr>`,
        )
        .join('')}</table>`
    : ''
}
${
  b.action
    ? `<p style="margin:0 0 20px"><a href="${e(b.action.url)}" style="display:inline-block;background:#2a2522;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:999px;font-size:14px">${e(b.action.label)}</a></p>`
    : ''
}
<p style="margin:0">${e(b.closing ?? 'Salam hangat,')}<br>Tim Arunika Journey</p>
${
  footer
    ? `<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #e6e1da;color:#6b625b;font-size:12px;line-height:18px">${e(footer.text)} <a href="${e(footer.url)}" style="color:#6b625b">${e(footer.label)}</a></p>`
    : ''
}
</td></tr></table>
</td></tr></table>
</body></html>`;
  return { subject, text, html };
}

const hello = (name: unknown) => `Halo ${str(name).trim() || 'Pelanggan'},`;

type Renderer = (p: Payload, siteUrl: string) => RenderedEmail;

const RENDERERS: Record<string, Renderer> = {
  quote_request_received: (p, site) =>
    compose('Permintaan Private Trip Anda sudah kami terima', {
      greeting: hello(p.name),
      paragraphs: [
        'Terima kasih. Permintaan Private Trip Anda sudah kami terima dan akan ditinjau tim kami. Kami menyusun proposal berisi itinerary, fasilitas, dan harga final, lalu mengirimkannya ke email ini.',
        'Simpan nomor permintaan di bawah. Dengan nomor dan email ini Anda bisa memeriksa perkembangannya kapan saja di halaman Cek Status.',
      ],
      facts: [['Nomor permintaan', str(p.code)]],
      action: {
        label: 'Cek status permintaan',
        url: siteLink(site, `/cek-status?tab=private&kode=${encodeURIComponent(str(p.code))}`),
      },
    }),

  contact_received: (p, site) =>
    compose('Pesan Anda sudah kami terima', {
      greeting: hello(p.name),
      paragraphs: [
        `Terima kasih telah menghubungi Arunika Journey. Pesan Anda sudah masuk ke tim kami dan akan dibalas dalam ${BUSINESS.responseTime} (${BUSINESS.serviceHours}).`,
        `Untuk hal yang mendesak, hubungi kami lewat WhatsApp ${BUSINESS.whatsapp.display}. Abaikan email ini bila Anda tidak merasa mengirim pesan.`,
      ],
      facts: [['Topik', str(p.topic)]],
      action: { label: 'Kunjungi Arunika Journey', url: siteLink(site, '/') },
    }),

  proposal_sent: (p, site) =>
    compose(`Proposal Private Trip ${str(p.code)} siap Anda tinjau`, {
      greeting: hello(p.name),
      paragraphs: [
        'Proposal perjalanan Anda sudah siap. Di dalamnya ada itinerary, fasilitas, dan harga final. Anda bisa menyetujuinya atau meminta revisi langsung dari halaman proposal.',
        'Tautan di bawah khusus untuk Anda. Jangan diteruskan ke orang lain.',
      ],
      facts: [
        ['Nomor permintaan', str(p.code)],
        ['Berlaku sampai', wibText(p.validUntil)],
      ],
      action: { label: 'Buka proposal', url: siteLink(site, p.link) },
    }),

  private_booking_created: (p, site) =>
    compose(`Booking ${str(p.kode_booking)} dibuat: selesaikan pembayaran DP`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Terima kasih sudah menyetujui proposal. Kami sudah membuat booking dan tagihan DP untuk perjalanan Anda. Transfer DP lalu unggah bukti transfer di halaman pesanan sebelum batas waktu.',
        'Tautan di bawah khusus untuk Anda. Jangan diteruskan ke orang lain.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Total', str(p.total)],
        ['DP yang dibayar', str(p.dp)],
        ['Batas pembayaran DP', wibText(p.batas)],
      ],
      action: { label: 'Buka halaman pembayaran', url: siteLink(site, p.link) },
    }),

  staff_invite: (p, site) =>
    compose('Undangan ke dashboard Arunika Journey', {
      greeting: hello(p.nama),
      paragraphs: [
        `${str(p.pengundang).trim() || 'Owner'} mengundang Anda ke dashboard Arunika Journey sebagai Admin Operasional.`,
        ...(str(p.pesan).trim() ? [str(p.pesan).trim()] : []),
        `Buka tautan di bawah untuk membuat kata sandi. Tautan berlaku ${str(p.hari) || '7'} hari dan hanya bisa dipakai satu kali. Setelah masuk pertama, Anda diminta mengaktifkan verifikasi dua langkah.`,
        'Tautan ini khusus untuk Anda. Jangan diteruskan ke orang lain. Abaikan email ini bila Anda tidak mengenal pengirimnya.',
      ],
      action: { label: 'Aktifkan akun', url: siteLink(site, p.link) },
    }),

  staff_password_reset: (p, site) =>
    compose('Atur ulang kata sandi dashboard Arunika Journey', {
      greeting: hello(p.nama),
      paragraphs: [
        'Kami menerima permintaan untuk mengatur ulang kata sandi akun dashboard Anda.',
        `Buka tautan di bawah untuk membuat kata sandi baru. Tautan berlaku ${str(p.menit) || '60'} menit dan hanya bisa dipakai satu kali. Setelah kata sandi diganti, semua perangkat yang sedang masuk akan keluar, dan Anda tetap memakai verifikasi dua langkah saat masuk.`,
        'Abaikan email ini bila Anda tidak memintanya; kata sandi Anda tidak berubah.',
      ],
      action: { label: 'Atur ulang kata sandi', url: siteLink(site, p.link) },
    }),

  staff_access_requested: (p, site) =>
    compose('Permintaan akses dashboard baru', {
      greeting: hello(p.nama),
      paragraphs: [
        `${str(p.pemohon).trim() || 'Seseorang'} meminta undangan ke dashboard Arunika Journey lewat layar Masuk.`,
        ...(str(p.catatan).trim() ? [`Catatan pemohon: ${str(p.catatan).trim()}`] : []),
        'Tinjau permintaan ini di halaman Pengguna dan Peran. Setujui hanya bila Anda mengenal orangnya; menolak tidak memberi tahu pemohon.',
      ],
      action: { label: 'Buka Pengguna dan Peran', url: siteLink(site, p.link) },
    }),

  private_booking_link: (p, site) =>
    compose(`Tautan pembayaran DP booking ${str(p.kode_booking)}`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Atas permintaan Anda, berikut tautan baru ke halaman pembayaran DP. Tautan sebelumnya tidak berlaku lagi. Transfer DP lalu unggah bukti transfer sebelum batas waktu.',
        'Tautan di bawah khusus untuk Anda. Jangan diteruskan ke orang lain.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Total', str(p.total)],
        ['DP yang dibayar', str(p.dp)],
        ['Batas pembayaran DP', wibText(p.batas)],
      ],
      action: { label: 'Buka halaman pembayaran', url: siteLink(site, p.link) },
    }),

  booking_pending_payment: (p, site) =>
    compose(`Booking ${str(p.kode_booking)}: menunggu pembayaran DP`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Booking Anda sudah tercatat. Selesaikan pembayaran DP dan unggah bukti transfer sebelum batas waktu agar kuota Anda tetap aman.',
        'Bila halaman pesanan tertutup, buka Cek Status dengan kode booking, email ini, dan empat digit terakhir nomor WhatsApp Anda.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Paket', str(p.paket)],
        ['Tanggal berangkat', str(p.tanggal) ? formatDateShort(str(p.tanggal)) : ''],
        ['Total', str(p.total)],
        ['DP yang dibayar', str(p.dp)],
        ['Batas pembayaran DP', wibText(p.batas_bayar)],
      ],
      action: { label: 'Cek status booking', url: siteLink(site, '/cek-status') },
    }),

  booking_confirmed: (p, site) =>
    compose(`Booking ${str(p.kode_booking)} dikonfirmasi`, {
      greeting: hello(p.nama),
      paragraphs: [
        'DP Anda sudah kami terima dan diverifikasi. Reservasi Anda dikonfirmasi. Terima kasih sudah memilih Arunika Journey.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Paket', str(p.paket)],
        ['Tanggal berangkat', str(p.tanggal) ? formatDateShort(str(p.tanggal)) : ''],
        ['Total', str(p.total)],
        ['DP diterima', str(p.dp)],
        ['Sisa pelunasan', str(p.sisa)],
        ['Batas pelunasan', str(p.jatuh_tempo) ? formatDateShort(str(p.jatuh_tempo)) : ''],
      ],
      action: { label: 'Cek status booking', url: siteLink(site, '/cek-status') },
    }),

  balance_paid: (p, site) =>
    compose(`Pelunasan booking ${str(p.kode_booking)} diterima`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Pelunasan Anda sudah kami terima dan diverifikasi. Pembayaran booking ini sekarang lunas. Terima kasih.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Pelunasan diterima', str(p.jumlah)],
        ['Total booking', str(p.total)],
      ],
      action: { label: 'Cek status booking', url: siteLink(site, '/cek-status') },
    }),

  booking_moved: (p, site) =>
    compose(`Jadwal booking ${str(p.kode_booking)} dipindah`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Tim kami memindahkan booking Anda ke tanggal keberangkatan lain pada paket yang sama, tanpa biaya pindah. Pembayaran yang sudah masuk tetap tercatat.',
        str(p.arah) === 'naik'
          ? `Harga jadwal baru lebih tinggi, jadi total naik ${str(p.selisih)}. Selisihnya dibayar bersama pelunasan.`
          : str(p.arah) === 'turun'
            ? `Harga jadwal baru lebih rendah, jadi total turun ${str(p.selisih)}.${str(p.refund) ? ` Kelebihan pembayaran ${str(p.refund)} kami kembalikan setelah disetujui; kami mengabari Anda lewat email.` : ''}`
            : 'Harga jadwal baru sama, jadi total tidak berubah.',
        'Bila tanggal baru tidak cocok, hubungi kami secepatnya.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Paket', str(p.paket)],
        ['Tanggal semula', str(p.tanggal_lama) ? formatDateShort(str(p.tanggal_lama)) : ''],
        ['Tanggal baru', str(p.tanggal_baru) ? formatDateShort(str(p.tanggal_baru)) : ''],
        ['Total baru', str(p.total_baru)],
        ['Refund diajukan', str(p.refund)],
        ['Batas pelunasan', str(p.jatuh_tempo)],
      ],
      action: { label: 'Cek status booking', url: siteLink(site, '/cek-status') },
    }),

  booking_party_changed: (p, site) =>
    compose(`Jumlah peserta booking ${str(p.kode_booking)} diubah`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Tim kami mengubah jumlah peserta booking Anda. Harga per orang tetap sama seperti saat Anda memesan.',
        ...(str(p.refund)
          ? [
              `Karena jumlah peserta berkurang, pengembalian dana sebesar ${str(p.refund)} sedang kami tinjau. Kami akan mengabari Anda lewat email setelah ada keputusan.`,
            ]
          : []),
        'Bila perubahan ini tidak sesuai, hubungi kami secepatnya.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Paket', str(p.paket)],
        ['Tanggal berangkat', str(p.tanggal) ? formatDateShort(str(p.tanggal)) : ''],
        ['Peserta semula', str(p.peserta_lama)],
        ['Peserta sekarang', str(p.peserta_baru)],
        ['Total baru', str(p.total)],
        ['DP yang dibayar', str(p.dp)],
        ['Batas pembayaran DP', wibText(p.batas_bayar)],
        ['Sudah dibayar', str(p.dibayar)],
        ['Sisa pelunasan', str(p.sisa)],
        ['Batas pelunasan', str(p.jatuh_tempo) ? formatDateShort(str(p.jatuh_tempo)) : ''],
      ],
      action: { label: 'Cek status booking', url: siteLink(site, '/cek-status') },
    }),

  waitlist_schedule_open: (p, site) => ({
    ...compose(`Jadwal ${str(p.paket)} sudah bisa dipesan`, {
      greeting: 'Halo,',
      paragraphs: [
        `Anda meminta kami memberi tahu saat ${str(p.paket) || 'trip ini'} punya jadwal yang bisa dipesan. Jadwalnya sekarang sudah dibuka.`,
        'Kursi tidak kami tahan untuk Anda: kuota terbatas dan tempat dipastikan saat pembayaran DP. Pemberitahuan ini hanya dikirim sekali; daftar lagi di halaman trip bila ingin diberi tahu untuk jadwal berikutnya.',
      ],
      facts: [['Paket', str(p.paket)]],
      action: { label: 'Lihat jadwal', url: siteLink(site, p.link) },
      footer: {
        text: 'Anda menerima email ini karena mendaftar "Beri tahu saya" di situs kami.',
        label: 'Berhenti dan hapus email saya dari daftar',
        url: siteLink(site, p.unsubscribe),
      },
    }),
    unsubscribeUrl: oneClickLink(site, p.unsubscribe),
  }),

  review_invite: (p, site) =>
    compose(`Bagaimana perjalanan ${str(p.paket) || 'Anda'}?`, {
      greeting: hello(p.nama),
      paragraphs: [
        `Terima kasih sudah berangkat bersama kami di ${str(p.paket) || 'perjalanan ini'}. Kami ingin mendengar pengalaman Anda, yang menyenangkan maupun yang perlu kami perbaiki.`,
        `Ulasan Anda diperiksa tim sebelum tampil di situs dan ditampilkan sebagaimana ditulis. Tautan ini khusus untuk reservasi Anda dan berlaku ${str(p.batas_hari) || '90'} hari setelah perjalanan.`,
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Paket', str(p.paket)],
      ],
      action: { label: 'Tulis ulasan', url: siteLink(site, p.link) },
    }),

  booking_cancelled: (p, site) =>
    compose(`Booking ${str(p.kode_booking)} dibatalkan`, {
      greeting: hello(p.nama),
      paragraphs: [
        str(p.oleh) === 'anda'
          ? 'Pembatalan booking Anda sudah kami proses dan kursinya dilepas.'
          : 'Booking Anda sudah dibatalkan oleh tim kami dan kursinya dilepas.',
        ...(str(p.alasan) ? [`Alasan: ${str(p.alasan)}`] : []),
        str(p.refund)
          ? `Pengajuan refund sebesar ${str(p.refund)} sedang kami tinjau. Kami akan mengabari Anda lewat email setelah ada keputusan.`
          : 'Tidak ada pengembalian dana untuk booking ini. Hubungi kami bila ada yang ingin Anda pastikan.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ...(str(p.refund) ? ([['Refund diajukan', str(p.refund)]] as [string, string][]) : []),
      ],
      action: { label: 'Cek status booking', url: siteLink(site, '/cek-status') },
    }),

  cancel_request_declined: (p, site) =>
    compose(`Pengajuan pembatalan booking ${str(p.kode_booking)}`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Pengajuan pembatalan booking Anda belum dapat kami proses. Booking Anda tetap berlaku.',
        `Keterangan dari tim kami: ${str(p.alasan)}`,
      ],
      facts: [['Kode booking', str(p.kode_booking)]],
      action: { label: 'Cek status booking', url: siteLink(site, '/cek-status') },
    }),

  refund_approved: (p, site) =>
    compose(`Refund booking ${str(p.kode_booking)} disetujui`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Refund Anda sudah disetujui. Dana akan kami transfer ke rekening pengirim pembayaran, dan kami mengabari Anda lagi setelah transfer dilakukan.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Refund disetujui', str(p.jumlah)],
      ],
      action: { label: 'Cek status booking', url: siteLink(site, '/cek-status') },
    }),

  refund_rejected: (p, site) =>
    compose(`Refund booking ${str(p.kode_booking)} tidak dapat diproses`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Mohon maaf, pengajuan refund untuk booking Anda tidak dapat kami setujui.',
        `Keterangan dari tim kami: ${str(p.alasan)}`,
        'Bila Anda ingin menanyakan keputusan ini, hubungi kami dengan kode booking di bawah.',
      ],
      facts: [['Kode booking', str(p.kode_booking)]],
      action: { label: 'Cek status booking', url: siteLink(site, '/cek-status') },
    }),

  refund_processed: (p, site) =>
    compose(`Refund booking ${str(p.kode_booking)} sudah ditransfer`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Refund Anda sudah kami transfer. Dana biasanya masuk dalam beberapa hari kerja, tergantung bank Anda.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Refund ditransfer', str(p.jumlah)],
      ],
      action: { label: 'Cek status booking', url: siteLink(site, '/cek-status') },
    }),

  balance_extended: (p, site) =>
    compose(`Batas pelunasan booking ${str(p.kode_booking)} diperpanjang`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Tim kami memperpanjang batas pelunasan booking Anda. Buka halaman status booking untuk melihat rekening tujuan dan mengunggah bukti transfer.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Sisa pelunasan', str(p.sisa)],
        ['Batas pelunasan baru', str(p.jatuh_tempo) ? formatDateShort(str(p.jatuh_tempo)) : ''],
      ],
      action: {
        label: 'Buka status booking',
        url: siteLink(site, `/cek-status?kode=${encodeURIComponent(str(p.kode_booking))}`),
      },
    }),

  balance_reminder: (p, site) =>
    compose(`Pengingat pelunasan booking ${str(p.kode_booking)}`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Sisa pembayaran booking Anda akan jatuh tempo sebentar lagi. Buka halaman status booking untuk melihat rekening tujuan dan mengunggah bukti transfer.',
        'Abaikan email ini bila Anda sudah melunasinya dan buktinya sedang kami periksa.',
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Sisa pelunasan', str(p.sisa)],
        ['Batas pelunasan', str(p.jatuh_tempo) ? formatDateShort(str(p.jatuh_tempo)) : ''],
      ],
      action: {
        label: 'Buka status booking',
        url: siteLink(site, `/cek-status?kode=${encodeURIComponent(str(p.kode_booking))}`),
      },
    }),

  balance_overdue: (p, site) =>
    compose(`Pelunasan booking ${str(p.kode_booking)} melewati batas`, {
      greeting: hello(p.nama),
      paragraphs: [
        'Sisa pembayaran booking Anda sudah melewati batas pelunasan. Mohon segera lunasi, atau hubungi kami bila Anda memerlukan waktu tambahan agar tim dapat membantu.',
        ...(str(p.batal_otomatis)
          ? [
              `Bila pelunasan belum kami terima sebelum ${formatDateShort(str(p.batal_otomatis))}, booking dibatalkan otomatis dan pengembalian dana mengikuti kebijakan pembatalan.`,
            ]
          : []),
      ],
      facts: [
        ['Kode booking', str(p.kode_booking)],
        ['Sisa pelunasan', str(p.sisa)],
        ['Batas pelunasan', str(p.jatuh_tempo) ? formatDateShort(str(p.jatuh_tempo)) : ''],
      ],
      action: {
        label: 'Buka status booking',
        url: siteLink(site, `/cek-status?kode=${encodeURIComponent(str(p.kode_booking))}`),
      },
    }),

  payment_rejected: (p, site) =>
    compose(`Bukti pembayaran booking ${str(p.kode_booking)} belum dapat diterima`, {
      greeting: hello(p.nama),
      paragraphs: [
        str(p.tahap) === 'pelunasan'
          ? 'Tim kami sudah memeriksa bukti transfer pelunasan Anda dan belum dapat memastikan pembayarannya. Booking Anda tetap berlaku.'
          : 'Tim kami sudah memeriksa bukti transfer Anda dan belum dapat memastikan pembayarannya.',
        `Alasan: ${str(p.alasan) || 'tidak dicantumkan'}`,
        ...(str(p.jatuh_tempo)
          ? [
              `Mohon unggah bukti yang baru paling lambat ${formatDateShort(str(p.jatuh_tempo))} agar booking tidak dibatalkan otomatis.`,
            ]
          : []),
        'Buka halaman status booking untuk melihat langkah selanjutnya.',
      ],
      facts: [['Kode booking', str(p.kode_booking)]],
      action: { label: 'Cek status booking', url: siteLink(site, '/cek-status') },
    }),
};

export const EMAIL_TEMPLATES = Object.keys(RENDERERS);

export function renderEmail(
  template: string,
  payload: Payload,
  siteUrl: string,
): RenderedEmail | null {
  const render = Object.hasOwn(RENDERERS, template) ? RENDERERS[template] : undefined;
  if (!render) return null;
  const email = render(payload, siteUrl);
  // Tombol tanpa URL (tautan tidak lolos) tidak boleh tampil sebagai tautan kosong.
  return email.html.includes('href=""')
    ? {
        ...email,
        html: email.html.replace(/<p style="margin:0 0 20px"><a href="".*?<\/a><\/p>/, ''),
      }
    : email;
}
