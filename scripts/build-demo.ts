/**
 * Membangun SITUS DEMO STATIS dari halaman publik (tanpa dashboard), untuk ditunjukkan ke lead atau klien.
 * Jalankan: npm run build:demo   (hasil: folder dist-demo/, unggah ke Cloudflare Pages lewat "Upload assets")
 *
 * Cara kerja: database demo terpisah (`arunika_demo`, dibuat ulang tiap build) diisi data contoh, aplikasi hasil build
 * dijalankan sementara terhadap database itu (dashboard dimatikan lewat DASHBOARD_ENABLED=false), lalu halaman publik
 * disalin menjadi berkas HTML. Alur booking dan Request a Quote dijalankan sungguhan SATU KALI dengan data fiktif,
 * hasil tiap langkahnya disimpan sebagai halaman contoh; skrip kecil di browser (scripts/demo/client.js) mencegat
 * form sehingga TIDAK ADA yang dikirim ke mana pun. Kode aplikasi dan build biasa tidak berubah.
 *
 * Syarat: `npm run build` sudah dijalankan (build:demo melakukannya), Postgres lokal menyala, dan foto bawaan ada di
 * public/foto (tidak ada di Git). Database pengembangan tidak disentuh.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import {
  HEADERS_FILE,
  ROBOTS_FILE,
  bookingCodeFrom,
  dynamicAssetsIn,
  fileFor,
  openSchedules,
  linksIn,
  pagePath,
  prepareHtml,
  type DemoMap,
} from './demo/lib';

const ROOT = process.cwd();
const OUT = path.join(ROOT, 'dist-demo');
const WORK = path.join(ROOT, '.demo');
const PORT = Number(process.env.DEMO_PORT ?? 4398);
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** Pembatas laju `bayar` aplikasi 10 per jam per IP; sisakan ruang. */
const MAX_FLOWS = 10;

function fail(message: string): never {
  console.error(`\nGagal: ${message}`);
  process.exit(1);
}

// --- Database demo ----------------------------------------------------------------------------------------------

function demoUrls(): { demo: string; admin: string } {
  const raw = process.env.DEMO_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!raw) fail('DATABASE_URL (atau DEMO_DATABASE_URL) belum diatur.');
  const url = new URL(raw);
  if (!['localhost', '127.0.0.1', 'postgres'].includes(url.hostname)) {
    fail('Build demo hanya berjalan terhadap Postgres lokal.');
  }
  if (!process.env.DEMO_DATABASE_URL) url.pathname = '/arunika_demo';
  if (!/demo/i.test(url.pathname)) fail('Nama database demo wajib mengandung "demo".');
  const admin = new URL(url);
  admin.pathname = '/postgres';
  return { demo: url.toString(), admin: admin.toString() };
}

async function recreateDatabase(demo: string, admin: string): Promise<void> {
  const name = new URL(demo).pathname.slice(1);
  if (!/^[a-z0-9_]+$/i.test(name)) fail('Nama database demo tidak sah.');
  const client = new pg.Client({ connectionString: admin });
  await client.connect();
  try {
    await client.query(`drop database if exists "${name}" with (force)`);
    await client.query(`create database "${name}"`);
  } finally {
    await client.end();
  }
}

function runNode(args: string[], env: NodeJS.ProcessEnv, label: string): void {
  console.log(`- ${label}`);
  const res = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (res.status !== 0) fail(`${label} gagal.`);
}

function serverEnv(databaseUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    // Kunci penyimpanan, email, dan Turnstile milik pemilik tidak boleh ikut ke server sementara ini.
    if (/^(R2_|EMAIL_|TURNSTILE_|STORAGE_|PUBLIC_MEDIA)/.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    DATABASE_URL: databaseUrl,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    PUBLIC_SITE_URL: ORIGIN,
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    EMAIL_TRANSPORT: 'dummy',
    STORAGE_DRIVER: 'local',
    UPLOAD_DIR: path.join(WORK, 'uploads'),
    MEDIA_DIR: path.join(WORK, 'uploads', 'public'),
    PUBLIC_MEDIA_BASE: '',
    TURNSTILE_SITE: '',
    TURNSTILE_SECRET: '',
    CSP_MODE: 'off',
    DASHBOARD_ENABLED: 'false',
  };
}

// --- HTTP dengan cookie ---------------------------------------------------------------------------------------

interface Reply {
  status: number;
  location: string | null;
  type: string;
  body: Buffer;
  text: string;
}

class Session {
  private readonly cookies = new Map<string, string>();

  async request(
    pathname: string,
    init: { method?: string; form?: Record<string, string>; json?: unknown } = {},
  ): Promise<Reply> {
    const headers: Record<string, string> = { Origin: ORIGIN };
    let body: string | undefined;
    if (init.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(init.form).toString();
    } else if (init.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers.Accept = 'application/json';
      body = JSON.stringify(init.json);
    }
    if (this.cookies.size) {
      headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const res = await fetch(`${ORIGIN}${pathname}`, {
      method: init.method ?? (body !== undefined ? 'POST' : 'GET'),
      headers,
      body,
      redirect: 'manual',
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const eq = pair!.indexOf('=');
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      if (value === '' || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const type = res.headers.get('content-type') ?? '';
    return {
      status: res.status,
      location: res.headers.get('location'),
      type,
      body: buf,
      text: /text|json|xml/.test(type) ? buf.toString('utf8') : '',
    };
  }
}

async function waitForServer(child: ChildProcess): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    if (child.exitCode !== null) fail('Server sementara berhenti sebelum siap.');
    try {
      const res = await fetch(`${ORIGIN}/healthz`);
      if (res.ok) return;
    } catch {
      // belum siap
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  fail('Server sementara tidak kunjung siap.');
}

// --- Penyimpanan hasil ------------------------------------------------------------------------------------------

const saved = new Set<string>();

async function write(rel: string, data: string | Buffer): Promise<void> {
  const file = path.join(OUT, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
}

/** Teks galat singkat dari halaman (untuk pesan peringatan), tanpa tag. */
function hint(html: string): string {
  const m = /role="alert"[^>]*>([\s\S]{0,600})/.exec(html);
  return (m ? m[1]! : html.slice(0, 200))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

async function savePage(pathname: string, html: string): Promise<void> {
  const rel = fileFor(pathname);
  await write(rel, prepareHtml(html, ORIGIN));
  saved.add(pathname.length > 1 ? pathname.replace(/\/$/, '') : '/');
}

// --- Penyalinan halaman ---------------------------------------------------------------------------------------

async function crawl(): Promise<string[]> {
  const session = new Session();
  const queue = new Set<string>([
    '/',
    '/trips',
    '/journal',
    '/help',
    '/about',
    '/contact',
    '/dokumentasi',
  ]);
  queue.add('/private-trip');
  queue.add('/private-trip/request');
  queue.add('/cek-status');

  const sitemap = await session.request('/sitemap.xml');
  for (const m of sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const p = pagePath(m[1]!, ORIGIN);
    if (p) queue.add(p);
  }

  const seen = new Set<string>();
  const slugs: string[] = [];
  while (queue.size) {
    const next = queue.values().next().value as string;
    queue.delete(next);
    if (seen.has(next)) continue;
    seen.add(next);
    const res = await session.request(next);
    if (res.status !== 200 || !res.type.includes('text/html')) {
      console.warn(`  dilewati (${res.status}): ${next}`);
      continue;
    }
    await savePage(next, res.text);
    if (/^\/trips\/[^/]+$/.test(next)) slugs.push(next.split('/')[2]!);
    for (const href of linksIn(res.text)) {
      const p = pagePath(href, ORIGIN);
      if (p && !seen.has(p)) queue.add(p);
    }
  }
  return slugs;
}

/** Halaman pilih jadwal untuk semua trip; alur lengkap (data, bayar, pesanan) untuk beberapa trip pertama. */
async function captureBookingFlows(slugs: string[], map: DemoMap): Promise<number> {
  let flows = 0;
  for (const slug of slugs) {
    const session = new Session();
    const jadwalPath = `/booking/${slug}/jadwal`;
    const page = await session.request(jadwalPath);
    if (page.status !== 200) continue;
    await savePage(jadwalPath, page.text);
    if (flows >= MAX_FLOWS) continue;
    // Jadwal pertama yang menerima 2 peserta (yang tersisa 1 kursi ditolak, lalu dicoba jadwal berikutnya).
    let post1: Reply | null = null;
    for (const schedule of openSchedules(page.text)) {
      const res = await session.request(jadwalPath, {
        form: { jadwal: schedule, peserta: '2', anak: '0' },
      });
      if (res.status === 303) {
        post1 = res;
        break;
      }
    }
    if (!post1) continue;
    const dataPath = `/booking/${slug}/data`;
    const data = await session.request(dataPath);
    if (data.status !== 200) continue;
    await savePage(dataPath, data.text);

    const post2 = await session.request(dataPath, {
      form: {
        nama: 'Rani Pratama',
        wa: '081200000099',
        // Satu email hanya boleh punya satu booking yang menunggu pembayaran: tiap alur memakai email berbeda.
        email: `rani.${flows + 1}@demo.arunika.test`,
        p0_nama: 'Rani Pratama',
        p0_khusus: '',
        p1_nama: 'Dimas Pratama',
        p1_khusus: '',
        setuju: '1',
      },
    });
    if (post2.status !== 303) {
      console.warn(`  alur ${slug}: data peserta ditolak (${post2.status})`);
      continue;
    }
    const payPath = `/booking/${slug}/bayar`;
    const pay = await session.request(payPath);
    if (pay.status !== 200) continue;
    await savePage(payPath, pay.text);

    const post3 = await session.request(payPath, { form: {} });
    const code = bookingCodeFrom(post3.location);
    if (post3.status !== 303 || !code) {
      console.warn(
        `  alur ${slug}: pembayaran tidak membuat pesanan (${post3.status}): ${hint(post3.text)}`,
      );
      continue;
    }
    const orderPath = `/pesanan/${code}`;
    const order = await session.request(orderPath);
    if (order.status !== 200) continue;
    await savePage(orderPath, order.text);

    map.next[jadwalPath] = `${dataPath}/`;
    map.next[dataPath] = `${payPath}/`;
    map.next[payPath] = `${orderPath}/`;
    map.next['/cek-status'] ??= `${orderPath}/`;
    flows += 1;
  }
  return flows;
}

async function captureQuoteConfirmation(map: DemoMap): Promise<void> {
  const session = new Session();
  const date = new Date(Date.now() + 75 * 86_400_000).toISOString().slice(0, 10);
  const res = await session.request('/private-trip/request/kirim', {
    json: {
      tujuan: ['Bromo', 'Yogyakarta'],
      tanggal: date,
      fleksibel: true,
      durasi: '4',
      dewasa: 2,
      anak: 0,
      anggaran: 'belum-tahu',
      cerita: 'Contoh permintaan untuk tampilan demo.',
      nama: 'Rani Pratama',
      email: 'rani@demo.arunika.test',
      email2: 'rani@demo.arunika.test',
      telepon: '812 0000 0099',
      sumber: '',
    },
  });
  if (res.status !== 200) {
    console.warn(`  Request a Quote contoh ditolak (${res.status}): ${res.text.slice(0, 200)}`);
    return;
  }
  const page = await session.request('/private-trip/request/konfirmasi');
  if (page.status !== 200) {
    console.warn(`  halaman konfirmasi tidak terbaca (${page.status})`);
    return;
  }
  await savePage('/private-trip/request/konfirmasi', page.text);
  map.requestConfirm = '/private-trip/request/konfirmasi/';
}

async function copyDynamicAssets(): Promise<{ copied: number; missing: string[] }> {
  const wanted = new Set<string>();
  const scan = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) scan(full);
      else if (/\.(html|css)$/.test(name)) wanted.add(full);
    }
  };
  scan(OUT);
  const assets = new Set<string>();
  for (const file of wanted) {
    for (const a of dynamicAssetsIn(await readFile(file, 'utf8'))) assets.add(a);
  }
  const session = new Session();
  let copied = 0;
  const missing: string[] = [];
  for (const asset of assets) {
    if (existsSync(path.join(OUT, fileFor(asset)))) continue;
    const res = await session.request(asset);
    if (res.status !== 200) {
      missing.push(asset);
      continue;
    }
    await write(fileFor(asset), res.body);
    copied += 1;
  }
  return { copied, missing };
}

/** Tautan sama-situs di hasil yang tidak punya berkas tujuan (selain yang memang dikecualikan). */
function unresolvedLinks(html: Map<string, string>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [page, text] of html) {
    if (page === '404.html') continue;
    for (const href of linksIn(text)) {
      const clean = href.split('#')[0]!.split('?')[0]!;
      if (!clean || clean === '/') continue;
      if (existsSync(path.join(OUT, fileFor(clean)))) continue;
      out.set(clean, [...(out.get(clean) ?? []), page]);
    }
  }
  return out;
}

async function main(): Promise<void> {
  if (!existsSync(path.join(ROOT, 'dist', 'server', 'entry.mjs'))) {
    fail('dist/ belum ada. Jalankan `npm run build:demo` (membangun dulu).');
  }
  if (!existsSync(path.join(ROOT, 'public', 'foto'))) {
    console.warn('Peringatan: public/foto tidak ada, gambar situs akan kosong.');
  }
  const tsx = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!existsSync(tsx)) fail('tsx belum terpasang (npm ci).');

  const { demo, admin } = demoUrls();
  console.log('Menyiapkan database demo (dibuat ulang)...');
  await recreateDatabase(demo, admin);
  await rm(WORK, { recursive: true, force: true });
  await mkdir(path.join(WORK, 'uploads', 'public'), { recursive: true });
  const env = serverEnv(demo);
  // drizzle-kit, bukan scripts/migrate.mjs (skrip itu untuk container Linux; jalur berkasnya tidak cocok di Windows).
  runNode([path.join(ROOT, 'node_modules', 'drizzle-kit', 'bin.cjs'), 'migrate'], env, 'migrasi');
  runNode([tsx, 'scripts/seed-dev.ts'], env, 'data contoh trip dan jurnal');
  runNode([tsx, 'scripts/seed-dashboard.ts'], env, 'data contoh reservasi dan ulasan');

  console.log('Menjalankan aplikasi sementara...');
  // Seed menolak NODE_ENV=production, jadi nilai itu hanya dipasang untuk server.
  const server = spawn(process.execPath, ['dist/server/entry.mjs'], {
    cwd: ROOT,
    env: { ...env, NODE_ENV: 'production' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  try {
    process.on('exit', () => server.kill());
    await waitForServer(server);
    await rm(OUT, { recursive: true, force: true });
    await cp(path.join(ROOT, 'dist', 'client'), OUT, { recursive: true });

    const map: DemoMap = { next: {}, requestConfirm: null };
    console.log('Menyalin halaman publik...');
    const slugs = await crawl();
    console.log('Merekam alur booking contoh...');
    const flows = await captureBookingFlows(slugs, map);
    await captureQuoteConfirmation(map);
    const notFound = await new Session().request('/__tidak-ada__');
    if (notFound.status === 404) await write('404.html', prepareHtml(notFound.text, ORIGIN));
    console.log('Menyalin gambar...');
    const assets = await copyDynamicAssets();

    await write('demo.js', await readFile(path.join(ROOT, 'scripts', 'demo', 'client.js'), 'utf8'));
    await write('demo.json', JSON.stringify(map, null, 2));
    await write('_headers', HEADERS_FILE);
    await write('robots.txt', ROBOTS_FILE);

    const pages = new Map<string, string>();
    const scanPages = async (dir: string): Promise<void> => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) await scanPages(full);
        else if (name.endsWith('.html'))
          pages.set(path.relative(OUT, full), await readFile(full, 'utf8'));
      }
    };
    await scanPages(OUT);
    const broken = unresolvedLinks(pages);

    console.log(
      `\nSelesai: ${pages.size} halaman, ${flows} alur booking contoh, ${assets.copied} gambar tambahan.`,
    );
    if (assets.missing.length)
      console.warn(
        `Gambar tidak ditemukan (${assets.missing.length}): ${assets.missing.slice(0, 8).join(', ')}`,
      );
    if (broken.size) {
      console.warn(`Tautan tanpa halaman tujuan (${broken.size}):`);
      for (const [href, from] of [...broken].slice(0, 25))
        console.warn(`  ${href}  <- ${from[0]}${from.length > 1 ? ` (+${from.length - 1})` : ''}`);
    }
    console.log(`Hasil: ${OUT}`);
  } finally {
    server.kill();
  }
}

await main();
