/**
 * Karusel testimoni di Tentang Kami: satu kutipan tampil, yang lain menunggu di kiri/kanan lalu bergeser masuk.
 * Berganti otomatis tiap 7 detik, berhenti saat kursor di atasnya, fokus ada di dalamnya, tab tersembunyi, atau
 * pengguna memilih "kurangi gerakan" (dalam hal itu hanya manual, tanpa geser). Tanpa skrip ini kutipan pertama tetap
 * terbaca dan kontrol (sembunyi lewat atribut hidden) tidak muncul.
 */
const INTERVAL = 7000;

function init(root: HTMLElement) {
  const slides = Array.from(root.querySelectorAll<HTMLElement>('.ab-ts'));
  const nav = root.querySelector<HTMLElement>('[data-testi-nav]');
  const dots = Array.from(root.querySelectorAll<HTMLElement>('[data-testi-dot]'));
  if (slides.length < 2 || !nav) return;
  nav.hidden = false;

  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  let cur = 0;
  let timer: number | undefined;
  let paused = false;

  function go(next: number, dir: 1 | -1) {
    next = (next + slides.length) % slides.length;
    if (next === cur) return;
    const out = slides[cur]!;
    const inn = slides[next]!;
    // Kutipan masuk mulai dari sisi seberangnya tanpa transisi, lalu bergeser ke tengah.
    inn.style.transition = 'none';
    inn.dataset.pos = dir > 0 ? 'after' : 'before';
    void inn.offsetWidth;
    inn.style.transition = '';
    inn.dataset.pos = 'on';
    inn.inert = false;
    out.dataset.pos = dir > 0 ? 'before' : 'after';
    out.inert = true;
    dots.forEach((d, i) => {
      if (i === next) d.setAttribute('aria-current', 'true');
      else d.removeAttribute('aria-current');
    });
    cur = next;
  }

  function stop() {
    window.clearInterval(timer);
    timer = undefined;
  }
  function start() {
    stop();
    if (still.matches || paused || document.hidden) return;
    timer = window.setInterval(() => go(cur + 1, 1), INTERVAL);
  }
  const manual = (next: number, dir: 1 | -1) => {
    go(next, dir);
    start();
  };

  root.querySelector('[data-testi-prev]')?.addEventListener('click', () => manual(cur - 1, -1));
  root.querySelector('[data-testi-next]')?.addEventListener('click', () => manual(cur + 1, 1));
  dots.forEach((d, i) => d.addEventListener('click', () => manual(i, i > cur ? 1 : -1)));
  root.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') manual(cur - 1, -1);
    else if (e.key === 'ArrowRight') manual(cur + 1, 1);
  });

  const hold = (v: boolean) => {
    paused = v;
    start();
  };
  root.addEventListener('mouseenter', () => hold(true));
  root.addEventListener('mouseleave', () => hold(root.matches(':focus-within')));
  root.addEventListener('focusin', () => hold(true));
  root.addEventListener('focusout', () => hold(root.matches(':hover')));
  document.addEventListener('visibilitychange', start);
  still.addEventListener('change', start);
  start();
}

document.querySelectorAll<HTMLElement>('[data-testi]').forEach(init);

export {};
