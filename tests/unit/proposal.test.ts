import { describe, expect, it } from 'vitest';
import {
  addDaysIso,
  describeIssue,
  jakartaToday,
  LIMITS,
  normalizeTime,
  parseProposalForm,
  parseRupiah,
  sendIssues,
  toFormValues,
  validateDraft,
  validUntilDate,
  type ProposalInput,
} from '../../src/features/quotes';
import { dpFor } from '../../src/features/pricing/pricing';

// 28 Nov 2026 12:00 UTC = 28 Nov 2026 19.00 WIB.
const NOW = new Date('2026-11-28T12:00:00Z');
const TODAY = jakartaToday(NOW);

const form = (pairs: [string, string][]) => new URLSearchParams(pairs);

/** Proposal lengkap yang lolos validasi kirim; `over` mengubah sebagian. */
function complete(over: Partial<ProposalInput> = {}): ProposalInput {
  const r = validateDraft({
    title: 'Proposal perjalanan Yogyakarta untuk',
    titleEm: 'keluarga Anda',
    itinerary: [
      {
        title: 'Tiba di Yogyakarta',
        items: [{ time: '8:30', title: 'Penjemputan', detail: 'Di bandara YIA' }],
      },
    ],
    included: ['Kendaraan privat dan BBM'],
    priceLines: [
      { label: 'Akomodasi', amount: 9_000_000 },
      { label: 'Transportasi', amount: 5_500_000 },
    ],
    priceTotal: 14_500_000,
    validUntil: addDaysIso(TODAY, 14),
    ...over,
  });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}

describe('parseRupiah', () => {
  it.each([
    ['4500000', 4_500_000],
    ['4.500.000', 4_500_000],
    ['Rp 4.500.000', 4_500_000],
    ['rp4.500.000', 4_500_000],
    ['  14.500.000  ', 14_500_000],
    ['0', 0],
  ])('%s -> %s', (input, expected) => {
    expect(parseRupiah(input)).toBe(expected);
  });

  it('kosong menjadi null', () => {
    expect(parseRupiah('')).toBeNull();
    expect(parseRupiah('   ')).toBeNull();
    expect(parseRupiah('Rp')).toBeNull();
  });

  it.each(['14,500,000', '4.500,50', '4500.5', '4.50.000', '-4500', 'abc', '1e6', '4 500 abc'])(
    '%s bukan angka (NaN)',
    (input) => {
      expect(parseRupiah(input)).toBeNaN();
    },
  );

  it('angka di luar batas bilangan aman ditolak', () => {
    expect(parseRupiah('9'.repeat(30))).toBeNaN();
  });
});

describe('normalizeTime', () => {
  it.each([
    ['8:30', '08.30'],
    ['08.30', '08.30'],
    ['8.05', '08.05'],
    ['23:59', '23.59'],
    ['0:00', '00.00'],
  ])('%s -> %s', (input, expected) => expect(normalizeTime(input)).toBe(expected));

  it('nilai yang bukan jam dikembalikan apa adanya (ditolak saat kirim)', () => {
    expect(normalizeTime('24.00')).toBe('24.00');
    expect(normalizeTime('pagi')).toBe('pagi');
    expect(normalizeTime('8:60')).toBe('8:60');
  });
});

describe('parseProposalForm: baris yang dihapus dari form', () => {
  it('celah indeks tidak merusak urutan (tombol Hapus di form hanya membuang baris)', () => {
    const raw = parseProposalForm(
      form([
        ['harga[0][label]', 'A'],
        ['harga[0][jumlah]', '1.000'],
        ['harga[3][label]', 'D'],
        ['harga[3][jumlah]', '2.000'],
        ['hari[2][judul]', 'Hari ketiga'],
        ['hari[0][judul]', 'Hari pertama'],
      ]),
    ) as { priceLines: { label: string }[]; itinerary: { title: string }[] };
    expect(raw.priceLines.map((l) => l.label)).toEqual(['A', 'D']);
    expect(raw.itinerary.map((d) => d.title)).toEqual(['Hari pertama', 'Hari ketiga']);
  });
});

describe('parseProposalForm', () => {
  it('menyusun hari, kegiatan, rincian harga, dan daftar fasilitas dengan urutan indeks yang benar', () => {
    const raw = parseProposalForm(
      form([
        ['judul', 'Proposal Bromo untuk'],
        ['judul_miring', 'tim Anda'],
        // sengaja tidak berurutan
        ['hari[1][judul]', 'Hari kedua'],
        ['hari[0][judul]', 'Hari pertama'],
        ['hari[0][kegiatan][1][jam]', '10:30'],
        ['hari[0][kegiatan][1][judul]', 'Candi'],
        ['hari[0][kegiatan][0][jam]', '08.00'],
        ['hari[0][kegiatan][0][judul]', 'Jemput'],
        ['hari[0][kegiatan][0][detail]', 'Bandara'],
        ['harga[0][label]', 'Akomodasi'],
        ['harga[0][jumlah]', 'Rp 4.500.000'],
        ['termasuk', ' Mobil \r\n\r\n  Hotel  \n'],
        ['tidak_termasuk', 'Tiket pesawat'],
        ['total', '14.500.000'],
        ['dasar', 'per rombongan'],
        ['berlaku', '2026-12-10'],
        ['catatan', 'Halo Kak'],
        ['pelunasan', 'H-7'],
      ]),
    );
    expect(raw).toMatchObject({
      title: 'Proposal Bromo untuk',
      titleEm: 'tim Anda',
      included: ['Mobil', 'Hotel'],
      excluded: ['Tiket pesawat'],
      priceTotal: 14_500_000,
      priceBasis: 'per rombongan',
      validUntil: '2026-12-10',
      customerNote: 'Halo Kak',
      settlementNote: 'H-7',
      priceLines: [{ label: 'Akomodasi', amount: 4_500_000 }],
    });
    const days = (raw as { itinerary: { title: string; items: { time: string }[] }[] }).itinerary;
    expect(days.map((d) => d.title)).toEqual(['Hari pertama', 'Hari kedua']);
    expect(days[0]!.items.map((i) => i.time)).toEqual(['08.00', '10:30']);
  });

  it('membuang baris yang seluruh kolomnya kosong, tetapi membawa baris yang sebagian terisi', () => {
    const raw = parseProposalForm(
      form([
        ['hari[0][judul]', ''],
        ['hari[0][kegiatan][0][jam]', ''],
        ['hari[0][kegiatan][0][judul]', ''],
        ['hari[1][judul]', 'Ada judul'],
        ['hari[1][kegiatan][0][jam]', ''],
        ['hari[1][kegiatan][0][judul]', 'Tanpa jam'],
        ['hari[1][kegiatan][1][jam]', ''],
        ['harga[0][label]', ''],
        ['harga[0][jumlah]', ''],
        ['harga[1][label]', 'Tanpa jumlah'],
        ['harga[1][jumlah]', ''],
        ['inap[0][nama]', ''],
        ['inap[1][nama]', 'Hotel X'],
      ]),
    ) as {
      itinerary: { title: string; items: { time: string; title: string }[] }[];
      priceLines: { label: string; amount: number }[];
      stays: { name: string }[];
    };
    expect(raw.itinerary).toHaveLength(1);
    expect(raw.itinerary[0]).toMatchObject({ title: 'Ada judul' });
    expect(raw.itinerary[0]!.items).toEqual([{ time: '', title: 'Tanpa jam', detail: '' }]);
    expect(raw.priceLines).toHaveLength(1);
    expect(raw.priceLines[0]!.label).toBe('Tanpa jumlah');
    expect(raw.priceLines[0]!.amount).toBeNaN();
    expect(raw.stays).toEqual([{ kicker: '', name: 'Hotel X', description: '', facts: '' }]);
  });

  it('mengabaikan indeks raksasa dan kunci yang tidak dikenal', () => {
    const raw = parseProposalForm(
      form([
        ['hari[100000][judul]', 'Jangan dibuat'],
        ['hari[0][kegiatan][99999][judul]', 'Jangan'],
        ['harga[500][label]', 'Jangan'],
        ['status', 'approved'],
        ['code', 'RQ-0000-0000'],
      ]),
    ) as Record<string, unknown>;
    expect(raw.itinerary).toEqual([]);
    expect(raw.priceLines).toEqual([]);
    expect(raw).not.toHaveProperty('status');
    expect(raw).not.toHaveProperty('code');
  });

  it('form kosong menghasilkan bawaan yang lolos validasi draf', () => {
    const r = validateDraft(parseProposalForm(form([])));
    expect(r.ok).toBe(true);
  });

  it('nilai bukan teks (berkas) diabaikan', () => {
    const entries: [string, FormDataEntryValue][] = [
      ['judul', new File(['x'], 'x.txt')],
      ['total', '100'],
    ];
    const raw = parseProposalForm({ entries: () => entries }) as { title: string };
    expect(raw.title).toBe('');
  });
});

describe('validateDraft (longgar)', () => {
  it('menerima pekerjaan setengah jadi', () => {
    const r = validateDraft({ title: 'Baru judul', itinerary: [{ title: '', items: [] }] });
    expect(r.ok).toBe(true);
  });

  it('menormalkan jam kegiatan dan memangkas spasi', () => {
    const r = validateDraft({
      title: '  Judul  ',
      itinerary: [{ title: 'H1', items: [{ time: '8:30', title: ' Jemput ' }] }],
    });
    expect(r.ok && r.value.itinerary[0]!.items[0]).toMatchObject({
      time: '08.30',
      title: 'Jemput',
    });
    expect(r.ok && r.value.title).toBe('Judul');
  });

  it('menolak angka yang bukan angka dan harga negatif atau terlalu besar', () => {
    const bad = (raw: object) => {
      const r = validateDraft(raw);
      return r.ok ? null : r.issues;
    };
    expect(bad({ priceTotal: Number.NaN })?.priceTotal).toMatch(/angka/);
    expect(bad({ priceTotal: -1 })?.priceTotal).toBeTruthy();
    expect(bad({ priceTotal: LIMITS.maxTotal + 1 })?.priceTotal).toBeTruthy();
    expect(bad({ priceTotal: 1.5 })?.priceTotal).toBeTruthy();
    expect(
      bad({ priceLines: [{ label: 'x', amount: Number.NaN }] })?.['priceLines.0.amount'],
    ).toMatch(/angka/);
  });

  it('menolak teks terlalu panjang, terlalu banyak baris, dan basis hitung tidak dikenal', () => {
    const bad = (raw: object) => {
      const r = validateDraft(raw);
      return r.ok ? null : r.issues;
    };
    expect(bad({ title: 'a'.repeat(121) })?.title).toMatch(/Maksimal 120/);
    expect(bad({ customerNote: 'a'.repeat(1501) })?.customerNote).toBeTruthy();
    expect(
      bad({ itinerary: Array.from({ length: LIMITS.days + 1 }, () => ({ title: 'x', items: [] })) })
        ?.itinerary,
    ).toMatch(/Maksimal/);
    expect(bad({ priceBasis: 'per kepala' })?.priceBasis).toBeTruthy();
  });

  it('tanggal berlaku harus tanggal nyata bila diisi', () => {
    expect(validateDraft({ validUntil: '2027-02-30' })).toMatchObject({ ok: false });
    expect(validateDraft({ validUntil: '' }).ok).toBe(true);
    expect(validateDraft({ validUntil: '2027-02-28' }).ok).toBe(true);
  });

  it('bukan objek ditangani tanpa melempar', () => {
    for (const raw of [null, undefined, 'teks', 42]) {
      const r = validateDraft(raw);
      expect(typeof r.ok).toBe('boolean');
    }
  });
});

describe('sendIssues (ketat)', () => {
  it('proposal lengkap lolos', () => {
    expect(sendIssues(complete(), NOW)).toEqual({});
  });

  it('proposal kosong ditolak dengan kunci yang menunjuk bidangnya', () => {
    const empty = validateDraft({});
    const issues = sendIssues((empty.ok ? empty.value : null)!, NOW);
    expect(Object.keys(issues).sort()).toEqual(
      ['included', 'itinerary', 'priceTotal', 'title', 'validUntil'].sort(),
    );
  });

  it('hari tanpa judul atau tanpa kegiatan, jam salah, dan kegiatan tanpa judul ditunjuk per baris', () => {
    const v = complete({
      itinerary: [
        { title: '', items: [] },
        { title: 'H2', items: [{ time: 'pagi', title: '', detail: '' }] },
      ],
    });
    const issues = sendIssues(v, NOW);
    expect(issues['itinerary.0.title']).toBeTruthy();
    expect(issues['itinerary.0.items']).toBeTruthy();
    expect(issues['itinerary.1.items.0.time']).toMatch(/Jam tidak valid/);
    expect(issues['itinerary.1.items.0.title']).toBeTruthy();
  });

  it('rincian harga harus berjumlah sama dengan harga final', () => {
    const v = complete({ priceTotal: 15_000_000 });
    const issues = sendIssues(v, NOW);
    expect(issues.priceLines).toMatch(/14\.500\.000/);
    expect(issues.priceLines).toMatch(/15\.000\.000/);
    expect(sendIssues(complete({ priceLines: [], priceTotal: 15_000_000 }), NOW)).toEqual({});
  });

  it('baris rincian wajib punya keterangan', () => {
    const v = complete({ priceLines: [{ label: '', amount: 14_500_000 }] });
    expect(sendIssues(v, NOW)['priceLines.0.label']).toBeTruthy();
  });

  it('masa berlaku: besok boleh, hari ini dan kemarin tidak, lebih dari 90 hari tidak', () => {
    const at = (iso: string) => sendIssues(complete({ validUntil: iso }), NOW).validUntil;
    expect(at(addDaysIso(TODAY, 1))).toBeUndefined();
    expect(at(addDaysIso(TODAY, LIMITS.maxValidDays))).toBeUndefined();
    expect(at(TODAY)).toMatch(/setelah hari ini/);
    expect(at(addDaysIso(TODAY, -1))).toMatch(/setelah hari ini/);
    expect(at(addDaysIso(TODAY, LIMITS.maxValidDays + 1))).toMatch(/90 hari/);
    expect(at('')).toMatch(/Pilih tanggal/);
  });

  it('harga final nol ditolak', () => {
    expect(sendIssues(complete({ priceLines: [], priceTotal: 0 }), NOW).priceTotal).toBeTruthy();
  });
});

describe('tanggal berlaku', () => {
  it('berakhir pukul 23.59.59 WIB pada hari yang dipilih', () => {
    expect(validUntilDate('2026-12-10').toISOString()).toBe('2026-12-10T16:59:59.000Z');
  });

  it('addDaysIso melintasi bulan dan tahun', () => {
    expect(addDaysIso('2026-12-25', 10)).toBe('2027-01-04');
    expect(addDaysIso('2027-03-01', -1)).toBe('2027-02-28');
  });
});

describe('toFormValues', () => {
  it('mengubah input tervalidasi menjadi nilai form (angka berpemisah titik, daftar per baris)', () => {
    const v = toFormValues(complete());
    expect(v.priceTotal).toBe('14.500.000');
    expect(v.priceLines).toEqual([
      { label: 'Akomodasi', amount: '9.000.000' },
      { label: 'Transportasi', amount: '5.500.000' },
    ]);
    expect(v.included).toBe('Kendaraan privat dan BBM');
    expect(v.itinerary[0]!.items[0]!.time).toBe('08.30');
  });

  it('nilai yang diparsir bisa ditampilkan kembali dan tidak melempar (angka rusak menjadi kosong)', () => {
    const raw = parseProposalForm(
      form([
        ['total', 'abc'],
        ['harga[0][label]', 'Akomodasi'],
        ['harga[0][jumlah]', '4,5 juta'],
        ['termasuk', 'A\nB'],
      ]),
    );
    const v = toFormValues(raw);
    expect(v.priceTotal).toBe('');
    expect(v.priceLines).toEqual([{ label: 'Akomodasi', amount: '' }]);
    expect(v.included).toBe('A\nB');
  });

  it.each([null, undefined, 'teks', 42, [], { itinerary: 'bukan array', priceLines: [null, 5] }])(
    'bentuk aneh (%j) tidak melempar',
    (src) => {
      const v = toFormValues(src);
      expect(v.itinerary).toEqual([]);
      expect(v.priceLines).toEqual([]);
      expect(v.title).toBe('');
    },
  );
});

describe('describeIssue', () => {
  it('menunjuk hari dan kegiatan dengan nomor mulai dari 1', () => {
    expect(describeIssue('itinerary.0.title', 'Judul hari wajib diisi.')).toBe(
      'Hari 1: Judul hari wajib diisi.',
    );
    expect(describeIssue('itinerary.1.items.2.time', 'Jam tidak valid.')).toBe(
      'Hari 2, kegiatan 3: Jam tidak valid.',
    );
    expect(describeIssue('itinerary.2.items', 'Setiap hari butuh minimal satu kegiatan.')).toBe(
      'Hari 3: Setiap hari butuh minimal satu kegiatan.',
    );
    expect(describeIssue('priceLines.3.label', 'Keterangan wajib diisi.')).toBe(
      'Rincian harga baris 4: Keterangan wajib diisi.',
    );
  });

  it('bidang umum diberi label, jalur tak dikenal menampilkan pesannya saja', () => {
    expect(describeIssue('priceTotal', 'Harga final wajib diisi.')).toBe(
      'Harga final: Harga final wajib diisi.',
    );
    expect(describeIssue('validUntil', 'Pilih tanggal.')).toBe('Masa berlaku: Pilih tanggal.');
    expect(describeIssue('entah.apa', 'Pesan saja.')).toBe('Pesan saja.');
  });
});

describe('dpFor (rumus DP bersama)', () => {
  it('persentase dari total, dibulatkan ke atas ke kelipatan Rp 1.000', () => {
    expect(dpFor(14_500_000, 30)).toBe(4_350_000);
    expect(dpFor(1_234_567, 30)).toBe(371_000);
    expect(dpFor(10_000_000, 0)).toBe(0);
    expect(dpFor(10_000_000, 100)).toBe(10_000_000);
  });

  it('tidak pernah melebihi total', () => {
    expect(dpFor(500, 30)).toBe(500);
    expect(dpFor(0, 30)).toBe(0);
  });

  it('menolak masukan yang tidak sah', () => {
    expect(() => dpFor(-1, 30)).toThrow(RangeError);
    expect(() => dpFor(1.5, 30)).toThrow(RangeError);
    expect(() => dpFor(1000, 101)).toThrow(RangeError);
    expect(() => dpFor(1000, 30.5)).toThrow(RangeError);
  });
});
