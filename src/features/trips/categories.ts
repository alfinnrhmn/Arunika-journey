/**
 * Kategori audiens paket (filter "Kategori" di /trips dan kolom Kategori di editor Paket). Yang disimpan di database
 * adalah `key`; label hanya untuk tampilan. Menambah kategori = menambah baris di sini.
 */
export const TRIP_CATEGORIES = [
  { key: 'pasangan', label: 'Pasangan' },
  { key: 'honeymoon', label: 'Honeymoon' },
  { key: 'anak-kecil', label: 'Anak kecil' },
  { key: 'remaja', label: 'Remaja' },
  { key: 'keluarga', label: 'Keluarga' },
  { key: 'solo', label: 'Solo' },
  { key: 'pasangan-muda', label: 'Pasangan muda' },
  { key: 'premium', label: 'Premium' },
  { key: 'alam-satwa', label: 'Alam & satwa' },
  { key: 'budaya', label: 'Budaya & sejarah' },
] as const;

export type TripCategoryKey = (typeof TRIP_CATEGORIES)[number]['key'];

const KEYS: ReadonlySet<string> = new Set(TRIP_CATEGORIES.map((c) => c.key));

export const isTripCategory = (v: unknown): v is TripCategoryKey =>
  typeof v === 'string' && KEYS.has(v);

export const categoryLabel = (key: string): string =>
  TRIP_CATEGORIES.find((c) => c.key === key)?.label ?? key;
