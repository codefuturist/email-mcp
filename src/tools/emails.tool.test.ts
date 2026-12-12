import type { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';

import type ImapService from '../services/imap.service.js';
import type MailReadService from '../services/mail-read.service.js';
import type { Email } from '../types/index.js';
import registerEmailsTools from './emails.tool.js';

type RegisteredTool = {
  name: string;
  handler: (params: Record<string, unknown>) => Promise<{
    content: { type: string; text: string }[];
    isError?: boolean;
  }>;
};

/** First text block of a tool result — the tests read only that. */
function bodyOf(out: { content: { type: string; text: string }[] }): string {
  return out.content[0]?.text ?? '';
}

/** Capture the registered get_email handler without spinning up a server. */
function captureGetEmail(email: Email): RegisteredTool {
  const registered: RegisteredTool[] = [];
  const server = {
    registerTool: (name: string, _def: unknown, handler: RegisteredTool['handler']) => {
      registered.push({ name, handler });
    },
  } as unknown as McpServer;

  registerEmailsTools(
    server,
    { getEmail: vi.fn().mockResolvedValue(email) } as unknown as MailReadService,
    { setFlags: vi.fn() } as unknown as ImapService,
  );

  const tool = registered.find((t) => t.name === 'get_email');
  if (!tool) throw new Error('get_email was not registered');
  return tool;
}

function makeEmail(overrides: Partial<Email> = {}): Email {
  return {
    id: '1',
    subject: 'Test',
    from: { address: 'a@example.com' },
    to: [{ address: 'b@example.com' }],
    date: '2026-12-12T00:00:00Z',
    seen: false,
    flagged: false,
    answered: false,
    hasAttachments: false,
    labels: [],
    messageId: '<m@example.com>',
    attachments: [],
    headers: {},
    bodyText: 'plain body',
    ...overrides,
  };
}

describe('get_email format=html', () => {
  it('returns the text/html part verbatim for a multipart/alternative mail', async () => {
    const html = '<div style="color:red">Hello <b>world</b></div>';
    const tool = captureGetEmail(makeEmail({ bodyText: 'Hello world', bodyHtml: html }));
    const out = await tool.handler({ format: 'html', maxLength: 0 });

    expect(out.isError).toBeUndefined();
    expect(bodyOf(out)).toContain('--- Body ---');
    expect(bodyOf(out)).toContain(html);
  });

  it('errors with actionable guidance for a plain-text-only mail', async () => {
    const tool = captureGetEmail(makeEmail({ bodyText: 'plain only', bodyHtml: undefined }));
    const out = await tool.handler({ format: 'html', maxLength: 0 });

    expect(out.isError).toBe(true);
    expect(bodyOf(out)).toContain('no HTML part');
    expect(bodyOf(out)).toContain('format=text');
  });

  it('applies maxLength truncation to the html part', async () => {
    const html = '<p>x'.repeat(200); // 400 chars
    const tool = captureGetEmail(makeEmail({ bodyHtml: html }));
    const out = await tool.handler({ format: 'html', maxLength: 50 });

    expect(bodyOf(out)).toContain(`${html.length - 50} more characters`);
    expect(bodyOf(out)).not.toContain(html);
    expect(bodyOf(out)).toContain(html.slice(0, 50));
  });

  it('keeps the default format=text conversion behaviour unchanged', async () => {
    const tool = captureGetEmail(
      makeEmail({ bodyText: undefined, bodyHtml: '<a href="https://x.com/a">link</a>' }),
    );
    const out = await tool.handler({ format: 'text', maxLength: 0 });

    expect(out.isError).toBeUndefined();
    expect(bodyOf(out)).toContain('[link](https://x.com/a)');
  });

  it('keeps format=full preferring bodyText unchanged', async () => {
    const tool = captureGetEmail(makeEmail({ bodyText: 'plain body', bodyHtml: '<p>html</p>' }));
    const out = await tool.handler({ format: 'full', maxLength: 0 });

    expect(bodyOf(out)).toContain('plain body');
    expect(bodyOf(out)).not.toContain('<p>html</p>');
  });

  it('keeps format=stripped behaviour unchanged', async () => {
    const tool = captureGetEmail(
      makeEmail({ bodyText: 'Thanks!\n> original message\n> more quote', bodyHtml: undefined }),
    );
    const out = await tool.handler({ format: 'stripped', maxLength: 0 });

    expect(bodyOf(out)).toContain('Thanks!');
    expect(bodyOf(out)).not.toContain('original message');
  });
});
