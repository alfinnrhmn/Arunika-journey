import type { APIRoute } from 'astro';
import { storedImageResponse } from '../../server/media-response';

/**
 * Foto bawaan /foto/<nama> dari wadah media, untuk server yang tidak punya folder public/foto (build dari Git: CI,
 * Cloudflare). Berkas statis di public/foto, bila ada, tetap didahulukan oleh server sebelum rute ini. Foto diunggah
 * ke wadah dengan `npm run media:upload-foto` atau `deploy/scripts/ops.sh media-upload-foto`.
 */
export const GET: APIRoute = ({ params }) => storedImageResponse('foto', params.key ?? '');
