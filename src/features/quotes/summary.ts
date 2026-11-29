import { budgets, durations } from '../../content/private-request';
import { formatPeserta, formatWaktu } from '../../components/private-trip/request/validate';
import type { RequestInput } from './schemas';

/** Baris ringkasan di halaman konfirmasi: [label, nilai]. Dibuat dari isian yang SUDAH tersimpan dan tervalidasi. */
export function confirmationRows(input: RequestInput): [string, string][] {
  const durasi = durations.find((d) => d.value === input.durasi)?.label ?? '';
  const anggaran = budgets.find((b) => b.value === input.anggaran)?.label ?? 'Dikosongkan';
  return [
    ['Tujuan', input.tujuan.length > 0 ? input.tujuan.join(', ') : 'Belum ditentukan'],
    ['Waktu', formatWaktu(input.tanggal, input.fleksibel)],
    ['Durasi', durasi],
    ['Peserta', formatPeserta(input.dewasa, input.anak)],
    ['Anggaran', anggaran],
    ['Nama', input.nama],
    ['Email', input.email],
  ];
}
