// Teks kartu Open Trip di beranda, dibentuk dari data katalog (harga, tanggal, dan sisa kursi dari server).
import type { TripCard } from '../../features/trips/queries';
import { seatLabel } from '../../features/schedules/seats';
import { formatDateShort, formatDuration, formatRupiah } from '../../lib/format';

export function homeCard(t: TripCard) {
  return {
    href: `/trips/${t.slug}`,
    title: t.title,
    where: t.where ?? '',
    badge: t.badge,
    meta: `${formatDuration(t.durationDays, t.nights)}. Harga mulai dari ${formatRupiah(t.basePrice)} / orang`,
    date: t.next
      ? `Berangkat ${formatDateShort(t.next.departureDate)}`
      : 'Belum ada jadwal terbuka',
    seats: t.next ? seatLabel(t.next.seatsLeft) : '',
    status: t.next?.status ?? ('ok' as const),
    photo: t.photo,
  };
}
