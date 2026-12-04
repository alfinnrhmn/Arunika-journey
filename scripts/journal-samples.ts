/**
 * Cerita CONTOH untuk Jurnal (fiktif), ditanam ke tabel `posts` oleh seed pengembangan (scripts/seed-dev.ts). Bukan
 * bagian aplikasi: halaman /journal hanya membaca database. Foto memakai nama foto bawaan (`foto/<nama>.webp`).
 * Isi cerita kedua dan seterusnya ditulis dengan penanda teks yang sama dengan form dashboard (features/journal/body.ts).
 */
import type { Block } from '../src/content/journal';

export interface JournalSample {
  slug: string;
  title: string;
  titleEm?: string;
  excerpt: string;
  cover: { foto: string; alt: string; caption?: string };
  topics: string[];
  /** Slug destinasi (tabel destinations) atau 'umum'. */
  destinasi: string;
  publishedAt: string;
  readMinutes?: number;
  author: string | null;
  note?: string;
  featured?: boolean;
  sample?: boolean;
  tripSlugs?: string[];
  cta?: unknown;
  nextSlug?: string;
  relatedSlugs?: string[];
  /** Blok (cerita pertama) atau teks bertanda. */
  body: Block[] | string;
}

const BODY: string[] = [
  // Sunrise tanpa keramaian
  `>> Penanjakan memang terkenal, tetapi bukan satu-satunya tempat menyambut fajar di Bromo. Ada beberapa titik lain yang lebih tenang bila Anda bersedia berjalan sedikit.

## Bukit Kingkong | Bukit Kingkong
Terbaik untuk: pemula, rombongan keluarga

Letaknya sedikit di bawah Penanjakan, dengan pagar kayu yang cukup lebar untuk berdiri berjajar. Pemandangan kaldera tetap utuh, dan biasanya lebih lega sampai setengah jam sebelum matahari terbit.

## Bukit Cinta | Bukit Cinta
Terbaik untuk: pasangan, fotografi

Sudutnya lebih rendah sehingga kerucut Batok terlihat lebih besar. Jalurnya pendek dan bisa dicapai dengan berjalan kaki dari tempat jip parkir.

![Deretan siluet orang menatap langit fajar](foto/penanjakan-menunggu-fajar.webp "Fajar dari titik pandang sisi utara.")

## Seruni Point dan Mentigen | Seruni dan Mentigen
Terbaik untuk: yang menginap di Cemoro Lawang

Dua titik ini dekat dengan penginapan, jadi Anda bisa berangkat lebih siang. Pemandu kami memilih titik di hari-H sesuai kabut dan jumlah jip di jalur.

> Titik terbaik adalah titik yang paling sedikit orangnya pada pagi itu, bukan yang paling terkenal.`,
  // Private Trip tiga generasi
  `>> Merancang perjalanan untuk kakek, orang tua, dan cucu sekaligus berarti memikirkan ritme, bukan sekadar daftar tempat.

## Mulai dari peserta paling lambat | Ritme rombongan

Kami menyusun itinerary dari langkah peserta yang paling perlu istirahat. Jarak jalan kaki dibatasi, kursi di mobil cukup lega, dan selalu ada jeda setelah makan siang.

## Satu kegiatan utama per hari | Satu kegiatan utama

Anak-anak cepat bosan dengan jadwal padat, orang tua cepat lelah. Satu kegiatan utama ditambah waktu bebas membuat semua orang masih punya tenaga untuk menikmati malam bersama.

## Penginapan yang memudahkan | Penginapan

Kamar bersebelahan atau vila satu atap membuat keluarga besar tetap dekat tanpa harus saling menunggu di lobi.

> Perjalanan keluarga yang berhasil diukur dari cerita yang dibawa pulang, bukan dari jumlah tempat yang didatangi.`,
  // Dieng tiga hari
  `>> Dieng paling enak dinikmati pelan. Tiga hari cukup untuk merasakan embun, candi, dan kehangatan warung di tepi telaga.

## Hari pertama: tiba dan menyesuaikan diri | Hari pertama

Sore hari dipakai berjalan di sekitar Telaga Warna sambil membiasakan diri dengan udara dingin. Malamnya, mi ongklok dan sate sapi di warung langganan.

## Hari kedua: Sikunir dan kompleks candi | Hari kedua

Berangkat dini hari ke Sikunir untuk melihat lautan awan, lalu turun untuk sarapan dan beristirahat. Siangnya mengunjungi Candi Arjuna saat cahaya masih lembut.

![Dua pejalan menyusuri punggungan bukit berkabut](foto/pendaki-bukit-hijau.webp)

## Hari ketiga: kebun dan pulang | Hari ketiga

Pagi terakhir untuk berjalan di antara kebun kentang dan kubis, membeli carica untuk oleh-oleh, lalu kembali dengan perjalanan yang tidak terburu-buru.`,
  // Relief Borobudur
  `>> Relief Borobudur dibaca searah jarum jam, dimulai dari gerbang timur. Mengetahui urutannya mengubah kunjungan menjadi sebuah cerita.

## Mulai dari gerbang timur | Gerbang timur

Pemandu kami memulai dari sisi timur karena di sanalah cerita dimulai. Panel-panel pertama menggambarkan kehidupan sehari-hari dan sebab-akibat perbuatan.

## Cahaya terbaik | Cahaya terbaik

Pagi hari, sinar matahari menyapu relief dari samping sehingga pahatan terlihat lebih dalam. Menjelang siang, cahaya datang dari atas dan detail mulai datar.

> Yang membuat relief hidup bukan hanya pahatannya, tetapi orang yang tahu cara menceritakannya.

## Aturan berkunjung | Aturan berkunjung

Kuota naik ke struktur candi dibatasi dan alas kaki khusus disediakan. Kami mengurus tiketnya sebelum Anda tiba.`,
  // Karimunjawa di luar musim ramai
  `>> Di luar libur panjang, Karimunjawa terasa seperti milik sendiri: kapal lebih lega, pantai lebih sepi, dan laut lebih bersahabat untuk snorkeling pemula.

## Kapan waktu terbaik | Waktu terbaik

April sampai Juni dan September sampai awal November biasanya punya laut paling tenang. Hindari puncak musim angin barat karena jadwal kapal bisa berubah.

## Apa yang berubah saat sepi | Saat sepi

Titik snorkeling tidak berdesakan, warung makan tidak antre, dan pemandu punya waktu lebih untuk menunjukkan sudut yang jarang dikunjungi.

![Pulau kecil berhutan dari udara](foto/pulau-udara-atas.webp "Pulau-pulau kecil di sekitar Karimunjawa.")

## Yang perlu disiapkan | Persiapan

Tabir surya ramah terumbu, obat antimabuk laut, dan uang tunai secukupnya. Sinyal di pulau kecil terbatas, jadi kabari keluarga sebelum menyeberang.`,
  // Cerita tamu Dieng
  `>> Rina datang bersama suami, dua anak, dan ibunya. Rencananya sederhana: melihat matahari terbit dan pulang dengan foto keluarga.

Yang ia ceritakan setelah pulang justru hal-hal kecil. Teh jahe hangat di warung pinggir jalan, anak-anak yang berlomba menghitung kebun kubis, dan ibunya yang ternyata kuat berjalan sampai gardu pandang.

> Kami tidak mengejar tempat. Kami mengejar waktu bersama, dan Dieng memberi banyak sekali.

Pemandu menyesuaikan jadwal ketika kabut terlalu tebal di pagi kedua. Sarapan dipindah lebih awal, dan rombongan menunggu langit bersih di teras penginapan sambil bermain kartu.

![Satu keluarga berjalan di antara kebun teh berkabut](foto/wonosobo-keluarga-teh.webp "Foto contoh.")`,
  // Open Trip atau Private Trip
  `>> Format perjalanan menentukan pengalaman. Tiga pertanyaan ini membantu Anda memilih dengan cepat.

## Berapa orang yang ikut? | Jumlah peserta

Datang sendiri, berdua, atau bertiga biasanya paling hemat dengan Open Trip: jadwal sudah tersedia dan Anda berbagi kendaraan dengan peserta lain. Rombongan enam orang atau lebih sering lebih nyaman dengan Private Trip.

## Seberapa fleksibel tanggal Anda? | Tanggal

Open Trip berangkat pada tanggal yang sudah terjadwal. Bila tanggal Anda tidak bisa digeser, Private Trip dirancang mengikuti tanggal Anda.

## Apakah ada kebutuhan khusus? | Kebutuhan khusus

Lansia, balita, menu khusus, atau keinginan menginap di tempat tertentu lebih mudah diatur di Private Trip.

| Pertimbangan | Open Trip | Private Trip |
| Jadwal | Tanggal tersedia | Mengikuti Anda |
| Harga | Per orang, terlihat sejak awal | Proposal untuk rombongan |
| Rombongan | Bergabung dengan peserta lain | Hanya rombongan Anda |`,
  // Setelah Request a Quote
  `>> Begitu Anda menekan Kirim di formulir Request a Quote, permintaan Anda mendapat nomor RQ dan masuk ke antrean tim kami.

## Pending Review | Pending Review

Tim membaca kebutuhan Anda dan, bila perlu, menghubungi untuk memastikan detail. Statusnya bisa Anda pantau di halaman Cek Status dengan nomor permintaan dan email.

## Menyusun proposal | Menyusun proposal

Perancang perjalanan menyusun itinerary, memilih penginapan, dan menghitung harga final untuk seluruh rombongan. Proposal dikirim ke email Anda dalam dua hari kerja.

## Setujui atau minta revisi | Setujui atau revisi

Anda bisa menyetujui proposal atau meminta perubahan langsung dari halaman proposal. Tidak ada pembayaran sebelum Anda setuju.

> Setelah disetujui, tagihan DP dikirim ke email dan booking Anda tercatat seperti booking Open Trip.`,
];

export const JOURNAL_SAMPLES: JournalSample[] = [
  {
    slug: 'fajar-yang-layak-ditunggu-di-bromo',
    title: 'Fajar yang layak ditunggu di Bromo',
    titleEm: 'Bromo',
    excerpt:
      'Jam berapa berangkat, di mana berdiri, dan kapan lautan pasir paling sepi. Catatan tim dari puluhan fajar di kaldera.',
    cover: {
      foto: 'bromo-lautan-kabut',
      alt: 'Gunung berapi dengan padang savana di bawah awan',
      caption:
        'Kaldera sebelum matahari menyentuh punggung bukit. Foto contoh dari situs referensi, akan diganti foto tim Arunika.',
    },
    topics: ['destinasi', 'alam', 'panduan'],
    destinasi: 'bromo',
    publishedAt: '2026-11-20',
    readMinutes: 8,
    author: 'Tim Lapangan Arunika',
    note: 'Diperiksa pemandu Bromo, diperbarui 20 November 2026',
    featured: true,
    sample: true,
    tripSlugs: ['bromo-sunrise-experience', 'dieng-golden-sunrise'],
    cta: {
      title: 'Siap berdiri \ndi {em} itu?',
      em: 'kaldera',
      body: 'Pilih tanggal di Open Trip Bromo yang sudah terjadwal, atau ceritakan rencana rombongan Anda dan tim kami menyusun proposalnya.',
    },
    nextSlug: 'dieng-dalam-tiga-hari-embun-candi-dan-mi-ongklok',
    relatedSlugs: [
      'karimunjawa-di-luar-musim-ramai',
      'private-trip-untuk-tiga-generasi-cara-merancangnya',
      'membaca-relief-borobudur-dari-sisi-yang-jarang-dilihat',
    ],
    body: [
      {
        type: 'lead',
        text: 'Matahari terbit di Bromo bukan soal datang paling awal. Ini tentang tahu di mana berdiri, kapan berangkat, dan kapan lautan pasir paling sepi.',
      },
      {
        type: 'heading',
        text: 'Kenapa pukul tiga pagi bukan pilihan terburuk',
        toc: 'Kenapa pukul tiga pagi',
        bestFor: 'pemula, keluarga',
      },
      {
        type: 'paragraph',
        text: 'Hampir semua orang tiba di titik pandang utama dalam gelombang yang sama. Jip berbaris, lampu ponsel menyala, dan kabut turun tepat saat semua orang mengangkat kamera.',
      },
      {
        type: 'paragraph',
        text: 'Kami berangkat lebih awal bukan untuk mengejar matahari, tetapi untuk mengejar jeda. Dua puluh menit sebelum rombongan lain datang, kaldera masih milik Anda, dan suara terdengar paling jelas: angin, langkah, lalu hening yang tidak bisa dijelaskan lewat foto.',
      },
      {
        type: 'heading',
        text: 'Lima titik pandang selain Penanjakan',
        toc: 'Lima titik pandang',
        bestFor: 'fotografi, pejalan yang suka sepi',
      },
      {
        type: 'paragraph',
        text: 'Bromo punya lebih dari satu panggung. Beberapa bukit di sisi selatan memberi sudut yang lebih rendah, dengan siluet kerucut Batok yang terbaca jelas. Dari sisi utara, kabut sering menggantung di bawah, sementara puncak Semeru muncul pelan-pelan di kejauhan.',
      },
      {
        type: 'image',
        foto: 'penanjakan-menunggu-fajar',
        alt: 'Deretan siluet orang berdiri di pagar kayu menatap langit fajar',
        caption: 'Titik pandang pagi hari, sebelum rombongan pertama tiba.',
      },
      {
        type: 'paragraph',
        text: 'Pemandu kami menentukan titik di hari-H, bukan di brosur. Arah angin, tebal kabut, dan jumlah jip di jalur menjadi alasan untuk berpindah lima menit lebih awal atau lebih lambat.',
      },
      {
        type: 'heading',
        text: 'Dari kaldera ke lautan pasir',
        toc: 'Dari kaldera ke lautan pasir',
        bestFor: 'pejalan kaki, penggemar lanskap',
      },
      {
        type: 'paragraph',
        text: 'Setelah matahari naik, jalan menurun ke lautan pasir terasa seperti masuk ke halaman lain dari buku yang sama. Warna berubah dari jingga ke abu hangat, dan kabut tipis masih bertahan di lereng.',
      },
      {
        type: 'quote',
        text: 'Yang paling Anda ingat nanti bukan puncaknya, melainkan menit-menit hening sebelum semua orang datang.',
      },
      {
        type: 'paragraph',
        text: 'Di sinilah ritme perjalanan menentukan. Jika rombongan tidak diburu jadwal, lima belas menit tambahan di lereng sering menjadi bagian yang paling diceritakan ulang.',
      },
      {
        type: 'heading',
        text: 'Yang perlu dibawa',
        toc: 'Yang perlu dibawa',
        bestFor: 'semua peserta',
      },
      {
        type: 'paragraph',
        text: 'Pagi di ketinggian lebih dingin dari perkiraan. Jaket tebal, kupluk, dan sarung tangan tipis jauh lebih berguna daripada lensa tambahan. Bawa masker atau buff karena debu pasir mudah beterbangan saat jip melaju.',
      },
      {
        type: 'gallery',
        images: [
          { foto: 'senja-pulau-palem', alt: 'Langit senja di atas pulau berpalem' },
          {
            foto: 'pendaki-bukit-hijau',
            alt: 'Dua pejalan menyusuri punggungan bukit hijau berkabut',
          },
        ],
      },
      {
        type: 'heading',
        text: 'Kapan waktu terbaik',
        toc: 'Kapan waktu terbaik',
        bestFor: 'yang bisa memilih tanggal',
      },
      {
        type: 'paragraph',
        text: 'Musim kemarau, kira-kira Mei sampai Oktober, memberi langit paling bersih. Bulan-bulan basah punya kabut dramatis, tetapi peluang melihat matahari penuh lebih kecil. Hari kerja biasanya jauh lebih sepi daripada akhir pekan dan libur panjang.',
      },
      {
        type: 'paragraph',
        text: 'Daripada bertanya titik mana yang harus dikunjungi, lebih tepat bertanya suasana apa yang Anda cari. Dari situ, itinerary biasanya menjadi jelas.',
      },
      { type: 'heading', text: 'Rencanakan perjalanan Anda', toc: 'Rencanakan perjalanan' },
      {
        type: 'table',
        head: ['Pengalaman', 'Di mana', 'Format di Arunika'],
        rows: [
          ['Sunrise tanpa keramaian', 'Titik pandang selatan dan utara', 'Open Trip Bromo Sunrise'],
          ['Jalan pagi di lautan pasir', 'Kaldera Bromo', 'Open Trip Bromo Sunrise'],
          [
            'Rombongan keluarga atau komunitas',
            'Bromo dan sekitarnya',
            'Private Trip (Request a Quote)',
          ],
          ['Digabung dengan dataran tinggi', 'Bromo ke Dieng', 'Private Trip (proposal)'],
        ],
      },
    ],
  },
  {
    slug: 'sunrise-tanpa-keramaian-lima-titik-pandang-selain-penanjakan',
    title: 'Sunrise tanpa keramaian: lima titik pandang selain Penanjakan',
    excerpt:
      'Bromo punya lebih dari satu panggung. Ini titik-titik yang kami pakai saat rombongan ingin sepi.',
    cover: {
      foto: 'penanjakan-menunggu-fajar',
      alt: 'Deretan siluet orang berdiri di pagar kayu menatap langit fajar',
    },
    topics: ['destinasi', 'alam'],
    destinasi: 'bromo',
    publishedAt: '2026-11-14',
    readMinutes: 7,
    author: 'Sekar Ayuningtyas',
    sample: true,
    body: BODY[0]!,
  },
  {
    slug: 'private-trip-untuk-tiga-generasi-cara-merancangnya',
    title: 'Private Trip untuk tiga generasi: cara merancangnya',
    excerpt:
      'Dari kecepatan langkah sampai jam istirahat, hal kecil yang membuat semua usia ikut menikmati.',
    cover: {
      foto: 'sandbar-perahu',
      alt: 'Perahu kecil di laut tenang dekat hamparan pasir putih',
    },
    topics: ['private-trip', 'keluarga', 'panduan'],
    destinasi: 'yogyakarta',
    publishedAt: '2026-11-06',
    readMinutes: 8,
    author: 'Fajar Nugroho',
    sample: true,
    body: BODY[1]!,
  },
  {
    slug: 'dieng-dalam-tiga-hari-embun-candi-dan-mi-ongklok',
    title: 'Dieng dalam tiga hari: embun, candi, dan mi ongklok',
    excerpt:
      'Ritme tiga hari yang tidak memaksa, dari kabut Sikunir sampai makan malam di warung pinggir telaga.',
    cover: {
      foto: 'pendaki-bukit-hijau',
      alt: 'Dua pejalan menyusuri punggungan bukit hijau berkabut',
    },
    topics: ['destinasi', 'kuliner'],
    destinasi: 'dieng',
    publishedAt: '2026-10-28',
    readMinutes: 9,
    author: 'Sekar Ayuningtyas',
    sample: true,
    body: BODY[2]!,
  },
  {
    slug: 'membaca-relief-borobudur-dari-sisi-yang-jarang-dilihat',
    title: 'Membaca relief Borobudur dari sisi yang jarang dilihat',
    excerpt: 'Urutan relief, cahaya terbaik, dan waktu yang jarang disebut.',
    cover: {
      foto: 'potret-perempuan-tenun',
      alt: 'Potret perempuan berselendang tenun menoleh ke arah jendela',
    },
    topics: ['budaya', 'panduan'],
    destinasi: 'yogyakarta',
    publishedAt: '2026-10-19',
    readMinutes: 10,
    author: 'Dimas Prasetyo',
    sample: true,
    body: BODY[3]!,
  },
  {
    slug: 'karimunjawa-di-luar-musim-ramai',
    title: 'Karimunjawa di luar musim ramai',
    excerpt:
      'Laut lebih tenang, kapal lebih lega, dan pulau-pulau kecil terasa seperti milik sendiri.',
    cover: {
      foto: 'pulau-udara-atas',
      alt: 'Pulau kecil berhutan dari udara dikelilingi air laut toska',
    },
    topics: ['alam', 'tips', 'destinasi'],
    destinasi: 'karimunjawa',
    publishedAt: '2026-10-09',
    readMinutes: 6,
    author: 'Maya Kirana',
    sample: true,
    body: BODY[4]!,
  },
  {
    slug: 'beyond-the-itinerary-rina-dan-keluarganya-di-dieng',
    title: 'Beyond the itinerary: Rina dan keluarganya di Dieng',
    excerpt:
      'Refleksi hangat dari tamu kami tentang pagi berembun, teh jahe, dan hal-hal yang tidak ada di jadwal.',
    cover: {
      foto: 'traveler-haluan-perahu',
      alt: 'Seorang tamu duduk di haluan perahu menatap tepi pulau',
    },
    topics: ['tamu', 'keluarga'],
    destinasi: 'dieng',
    publishedAt: '2026-09-30',
    readMinutes: 4,
    author: 'Raka Wiratama',
    sample: true,
    body: BODY[5]!,
  },
  {
    slug: 'open-trip-atau-private-trip-cara-memilih-yang-tepat',
    title: 'Open Trip atau Private Trip? Cara memilih yang tepat',
    excerpt: 'Tiga pertanyaan sederhana yang menentukan format perjalanan paling cocok untuk Anda.',
    cover: {
      foto: 'senja-pulau-palem',
      alt: 'Matahari terbenam di balik pulau berpalem',
    },
    topics: ['panduan', 'open-trip', 'private-trip'],
    destinasi: 'umum',
    publishedAt: '2026-09-18',
    readMinutes: 5,
    author: 'Fajar Nugroho',
    sample: true,
    body: BODY[6]!,
  },
  {
    slug: 'apa-yang-terjadi-setelah-anda-menekan-request-a-quote',
    title: 'Apa yang terjadi setelah Anda menekan Request a Quote',
    excerpt:
      'Dari status Pending Review sampai proposal di email Anda: alurnya, waktunya, dan siapa yang membalas.',
    cover: {
      foto: 'senja-perahu-tenang',
      alt: 'Perahu kecil di laut tenang saat matahari jingga tenggelam',
    },
    topics: ['private-trip', 'panduan'],
    destinasi: 'umum',
    publishedAt: '2026-09-05',
    readMinutes: 5,
    author: 'Dimas Prasetyo',
    sample: true,
    body: BODY[7]!,
  },
];
