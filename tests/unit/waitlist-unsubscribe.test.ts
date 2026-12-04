import { describe, expect, it } from 'vitest';
import {
  readUnsubscribeToken,
  unsubscribePath,
  unsubscribeToken,
} from '../../src/features/waitlist/unsubscribe';

const SECRET = 'rahasia-uji-bukan-sungguhan-0123456789abcdef';
const ID = '01a20b96-bdc9-780e-821e-960635abda90';

describe('token berhenti Beri tahu saya', () => {
  it('token sah dibaca kembali menjadi id; huruf besar pada id tetap dikenali', () => {
    const t = unsubscribeToken(ID, SECRET);
    expect(readUnsubscribeToken(t, SECRET)).toBe(ID);
    const [, sig] = t.split('.');
    expect(readUnsubscribeToken(`${ID.toUpperCase()}.${sig}`, SECRET)).toBe(ID);
  });

  it('tanda tangan diubah, rahasia lain, id lain, atau bentuk rusak ditolak', () => {
    const t = unsubscribeToken(ID, SECRET);
    const other = '01a20b96-bdc9-780e-821e-960635abda91';
    const flip = t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A');
    for (const bad of [
      flip,
      `${other}.${t.split('.')[1]}`,
      ID,
      `${ID}.`,
      'bukan-token',
      '',
      `${t}x`,
      'x'.repeat(500),
    ]) {
      expect(readUnsubscribeToken(bad, SECRET), bad.slice(0, 40)).toBeNull();
    }
    expect(readUnsubscribeToken(t, `${SECRET}-lain`)).toBeNull();
  });

  it('jalur tautan relatif ke situs sendiri', () => {
    const t = unsubscribeToken(ID, SECRET);
    expect(unsubscribePath(t)).toBe(`/beri-tahu/berhenti?t=${t}`);
  });
});
