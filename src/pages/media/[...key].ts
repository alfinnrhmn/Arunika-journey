import type { APIRoute } from 'astro';
import { storedImageResponse } from '../../server/media-response';

/**
 * Menyajikan foto Pustaka Media dari wadah media (disk lokal atau R2) di /media/<kunci>. Dipakai bila
 * `PUBLIC_MEDIA_BASE` kosong; bila terisi, halaman mengambil foto langsung dari bucket publik. Pagar kunci dan header
 * ada di `storedImageResponse`.
 */
export const GET: APIRoute = ({ params }) => storedImageResponse('media', params.key ?? '');
