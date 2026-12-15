import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { dashboardEnabled, isDashboardPath } from '../../src/server/dashboard-switch';

describe('sakelar dashboard', () => {
  it('hidup bila tidak diisi atau kosong (perilaku bawaan)', () => {
    expect(dashboardEnabled({})).toBe(true);
    expect(dashboardEnabled({ DASHBOARD_ENABLED: '' })).toBe(true);
    expect(dashboardEnabled({ DASHBOARD_ENABLED: '   ' })).toBe(true);
  });

  it('hidup untuk nilai "ya" yang jelas, tanpa peduli huruf besar dan spasi', () => {
    for (const v of ['true', 'TRUE', ' True ', '1', 'on', 'yes']) {
      expect(dashboardEnabled({ DASHBOARD_ENABLED: v })).toBe(true);
    }
  });

  it('mati untuk false, 0, off, no, dan salah ketik (tertutup)', () => {
    for (const v of ['false', 'FALSE', '0', 'off', 'no', 'flase', 'disabled', 'nonaktif']) {
      expect(dashboardEnabled({ DASHBOARD_ENABLED: v })).toBe(false);
    }
  });

  it('hanya alamat /dashboard dan turunannya yang dianggap dashboard', () => {
    expect(isDashboardPath('/dashboard')).toBe(true);
    expect(isDashboardPath('/dashboard/')).toBe(true);
    expect(isDashboardPath('/dashboard/masuk')).toBe(true);
    expect(isDashboardPath('/dashboard/reservasi/abc/ringkasan.pdf')).toBe(true);
    expect(isDashboardPath('/dashboardku')).toBe(false);
    expect(isDashboardPath('/')).toBe(false);
    expect(isDashboardPath('/pesanan/ARJ-2612-0001')).toBe(false);
    expect(isDashboardPath('/cek-status')).toBe(false);
  });

  it('paket rilis meneruskan sakelar ke aplikasi, bawaannya hidup', () => {
    const compose = readFileSync('deploy/compose.release.yml', 'utf8');
    expect(compose).toContain('DASHBOARD_ENABLED: ${DASHBOARD_ENABLED:-true}');
  });
});
