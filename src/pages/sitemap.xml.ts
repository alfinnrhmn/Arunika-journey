import type { APIRoute } from 'astro';
import { STATIC_PATHS, buildSitemap, siteOrigin, sitemapEntries } from '../features/seo';
import { getDb } from '../server/db';

export const prerender = false;

export const GET: APIRoute = async ({ url }) => {
  const origin = siteOrigin(process.env, url);
  let entries;
  try {
    entries = await sitemapEntries(getDb());
  } catch {
    // Database tidak terjangkau: tetap sajikan halaman tetap daripada galat 500 untuk perayap.
    entries = STATIC_PATHS.map((path) => ({ path }));
  }
  return new Response(buildSitemap(origin, entries), {
    headers: {
      'content-type': 'application/xml; charset=utf-8',
      'cache-control': 'public, max-age=900',
    },
  });
};
