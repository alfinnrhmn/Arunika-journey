/**
 * Dasar semua tes e2e: setiap halaman diawasi, dan tes GAGAL bila ada pelanggaran Content-Security-Policy (server
 * uji menegakkannya) atau galat JavaScript yang tidak tertangkap.
 */
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { BASE_URL, statePath } from './env';

export async function watch(context: BrowserContext, problems: string[]) {
  await context.exposeBinding('__cspViolation', (_source, text: string) => {
    problems.push(`CSP: ${text}`);
  });
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const report = (window as unknown as { __cspViolation?: (t: string) => void }).__cspViolation;
      report?.(`${e.effectiveDirective} ${e.blockedURI} di ${location.pathname}`);
    });
  });
  context.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) problems.push(`Konsol: ${m.text()}`);
  });
  context.on('weberror', (e) => problems.push(`Galat JavaScript: ${e.error().message}`));
}

/** Banner cookie menutupi bagian bawah layar; pilih "Hanya yang perlu" bila muncul. */
export async function dismissConsent(page: Page) {
  const reject = page.getByRole('button', { name: 'Hanya yang perlu' });
  if (await reject.isVisible()) await reject.click();
}

export const test = base.extend<{ problems: string[]; staff: Page }>({
  problems: [
    async ({}, use) => {
      const problems: string[] = [];
      await use(problems);
      expect(problems, 'pelanggaran CSP atau galat JavaScript').toEqual([]);
    },
    { auto: true },
  ],
  context: async ({ context, problems }, use) => {
    await watch(context, problems);
    await use(context);
  },
  /** Halaman terpisah dengan sesi Owner (dibuat auth.setup.ts). */
  staff: async ({ browser, problems }, use) => {
    const context = await browser.newContext({
      baseURL: BASE_URL,
      locale: 'id-ID',
      timezoneId: 'Asia/Jakarta',
      storageState: statePath('owner.json'),
      // Staf selalu desktop, juga di project ponsel: kerangka dashboard (sidebar) belum responsif.
      viewport: { width: 1440, height: 900 },
      isMobile: false,
      hasTouch: false,
    });
    await watch(context, problems);
    await use(await context.newPage());
    await context.close();
  },
});

export { expect };
