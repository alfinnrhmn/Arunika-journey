import { describe, expect, it } from 'vitest';
import { contactForm } from '../../src/content/about';
import { whatsappChatUrl } from '../../src/lib/whatsapp';

describe('whatsappChatUrl', () => {
  it('mengodekan teks termasuk baris baru', () => {
    expect(whatsappChatUrl('628123456789', 'Halo\nNama: ')).toBe(
      'https://wa.me/628123456789?text=Halo%0ANama%3A%20',
    );
  });

  it('tidak membuat tautan untuk nomor yang tidak sah', () => {
    expect(whatsappChatUrl('', 'Halo')).toBeNull();
    expect(whatsappChatUrl('0812-3456', 'Halo')).toBeNull();
    expect(whatsappChatUrl('1234567', 'Halo')).toBeNull();
  });
});

describe('templat pesan WhatsApp kontak', () => {
  it('ada satu templat untuk setiap topik dan semuanya menyapa Arunika', () => {
    for (const topic of contactForm.topics) {
      const t = contactForm.templates[topic as keyof typeof contactForm.templates];
      expect(t, topic).toBeTruthy();
      expect(t.text).toContain('Arunika Journey');
      expect(t.text).toContain('Nama:');
    }
  });
});
