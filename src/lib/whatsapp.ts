/**
 * Tautan percakapan WhatsApp dengan pesan yang sudah terisi. `digits` = nomor format internasional tanpa tanda
 * (mis. 628123456789); selain 8 sampai 15 angka dianggap belum ada nomornya dan hasilnya `null` (jangan membuat
 * tautan ke nomor palsu). Teks dikodekan untuk URL; baris baru dipertahankan.
 */
export function whatsappChatUrl(digits: string, text: string): string | null {
  if (!/^\d{8,15}$/.test(digits)) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}
