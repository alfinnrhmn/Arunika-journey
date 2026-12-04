/**
 * PROFIL USAHA: satu-satunya tempat identitas, kontak, rekening, dan angka layanan situs.
 *
 * SEMUA NILAI DI SINI DATA CONTOH (proyek ini studi kasus). Saat dipakai usaha sungguhan, ganti nilai di berkas ini
 * saja; halaman, dokumen legal, dan email mengambilnya dari sini. Nilai sengaja dibuat jelas fiktif agar tidak ada
 * uang atau pesan yang nyasar ke pihak nyata: nomor WhatsApp berawalan 0800 (nomor bebas pulsa, bukan nomor seluler),
 * bank "Bank Contoh", dan NIB/izin bernomor nol.
 *
 * Rekening di sini hanya bawaan: Owner dapat menggantinya di Dashboard > Pengaturan tanpa mengubah kode.
 * Aturan bisnis (DP, pelunasan, refund) TIDAK di sini, melainkan di Pengaturan dan `features/booking`.
 */
export const BUSINESS = {
  brand: 'Arunika Journey',
  legalName: 'PT Arunika Journey Nusantara',
  entityForm: 'Perseroan Terbatas (PT)',
  /** Nomor Induk Berusaha (OSS). */
  nib: '0000000000000',
  tourismLicense: 'Sertifikat Standar Biro Perjalanan Wisata No. 0000/BPW/2026',
  address: 'Jl. Contoh Raya No. 12, Sleman, DI Yogyakarta 55281',
  responsiblePerson: 'Andini Pratama (Direktur)',
  association: 'Anggota asosiasi biro perjalanan wisata daerah',
  /** Tanggal dokumen usaha terakhir diperiksa (teks tampil). */
  documentsCheckedAt: '1 Des 2026',

  email: 'halo@arunikajourney.id',
  privacyEmail: 'privasi@arunikajourney.id',
  /** WhatsApp admin: tampilan dan digit format internasional (dipakai tautan wa.me). */
  whatsapp: { display: '+62 800-0000-0000', digits: '628000000000' },
  serviceHours: 'Senin sampai Sabtu, 08.00 sampai 20.00 WIB',
  responseTime: '1 x 24 jam pada jam layanan',
  /** Kontak darurat selama perjalanan (24 jam). */
  emergencyContact: '+62 800-0000-0000 (24 jam selama trip berjalan)',

  /** Rekening bawaan transfer manual; Pengaturan didahulukan bila sudah diisi Owner. */
  bankAccounts: [
    { bank: 'Bank Contoh', number: '0000000000', holder: 'PT Arunika Journey Nusantara' },
  ],
  paymentMethods: 'Transfer bank ke rekening atas nama PT Arunika Journey Nusantara',

  /** Estimasi layanan (teks tampil). */
  sla: {
    paymentVerification: '1 x 24 jam pada jam layanan',
    paymentVerificationLimit: '1 x 24 jam',
    proposal: '2 hari kerja',
    complaint: '3 hari kerja',
    dataRequest: '3 x 24 jam',
    scheduleCancelNotice: 'H-3',
  },

  /** Batas usia peserta anak. */
  childAge: 'usia 3 sampai 11 tahun',
  minimumQuota: '4 peserta',
  noShowMinutes: 30,

  providers: {
    payment: 'Belum ada penyedia pembayaran digital; pembayaran lewat transfer bank manual',
    email: 'Resend (layanan email transaksional)',
    hosting: 'Server di Indonesia (contoh: VPS dengan Docker)',
    analytics: 'Google Analytics 4',
  },
  insurance:
    'Asuransi perjalanan domestik untuk setiap peserta Open Trip, melalui mitra asuransi berizin OJK',
  partners: 'Pemandu lokal bersertifikat',
  award: 'Pilihan wisatawan 2026',
  rating: { average: '4,8', count: 126 },

  legal: {
    effectiveDate: '1 Des 2026',
    /** Tanggal yang sama (YYYY-MM-DD, WIB): tanggal berlaku versi awal dokumen legal saat dicatat ke database. */
    effectiveIso: '2026-12-01',
    domicile: 'Pengadilan Negeri Sleman',
    disputeForum:
      'Badan Penyelesaian Sengketa Konsumen (BPSK) setempat atau Pengadilan Negeri Sleman',
    complaintChannel: 'email halo@arunikajourney.id atau WhatsApp +62 800-0000-0000',
    /** Lama penyimpanan data pribadi. */
    retention: {
      bookingData: '5 tahun sejak perjalanan selesai',
      paymentProof: '10 tahun (kewajiban pembukuan dan perpajakan)',
      staleRequests: '1 tahun sejak permintaan ditutup',
      healthData: '30 hari setelah perjalanan selesai',
      logs: '1 tahun',
    },
  },
} as const;
