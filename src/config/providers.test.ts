import { describe, expect, it } from 'vitest';
import { detectProvider } from './providers.js';

describe('detectProvider', () => {
  it('uses the GMX.com servers for gmx.com addresses', () => {
    const provider = detectProvider('someone@gmx.com');
    expect(provider?.imap.host).toBe('imap.gmx.com');
    expect(provider?.smtp.host).toBe('mail.gmx.com');
  });

  it('keeps the gmx.net servers for German GMX addresses', () => {
    expect(detectProvider('someone@gmx.de')?.imap.host).toBe('imap.gmx.net');
    expect(detectProvider('someone@gmx.net')?.smtp.host).toBe('mail.gmx.net');
  });
});
