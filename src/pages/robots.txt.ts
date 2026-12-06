import type { APIRoute } from 'astro';
import { robotsTxt, siteOrigin } from '../features/seo';

export const prerender = false;

export const GET: APIRoute = ({ url }) =>
  new Response(robotsTxt(siteOrigin(process.env, url)), {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    },
  });
