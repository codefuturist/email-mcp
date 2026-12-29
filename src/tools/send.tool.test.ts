import fs, { type FileHandle } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import createServer from '../server.js';
import type ImapService from '../services/imap.service.js';
import type SmtpService from '../services/smtp.service.js';
import registerDraftTools from './drafts.tool.js';
import registerSendTools, { attachmentInputSchema } from './send.tool.js';

describe('attachmentInputSchema', () => {
  it('accepts a bare path and an object with inline metadata', () => {
    expect(attachmentInputSchema.parse('/tmp/a.pdf')).toBe('/tmp/a.pdf');
    expect(
      attachmentInputSchema.parse({
        path: '/tmp/logo.png',
        cid: 'logo@x',
        contentType: 'image/png',
        filename: 'brand.png',
      }),
    ).toMatchObject({ cid: 'logo@x' });
  });

  it('rejects an unknown key rather than silently dropping it', () => {
    // A caller writing contentId instead of cid would otherwise get a send
    // that "succeeds" with an image that never embeds.
    expect(() =>
      attachmentInputSchema.parse({ path: '/tmp/logo.png', contentId: 'logo@x' }),
    ).toThrow();
  });
});

const reply = { account: 'personal', emailId: '1', body: 'Hello' };
const recipient = { to: ['recipient@example.test'] };

describe.each([
  {
    tool: 'send_email',
    method: 'sendEmail',
    args: { account: 'personal', ...recipient, subject: 'Test', body: 'Hello' },
  },
  { tool: 'reply_email', method: 'replyToEmail', args: reply },
  { tool: 'forward_email', method: 'forwardEmail', args: { ...reply, ...recipient } },
  { tool: 'send_draft', method: 'sendDraft', args: { account: 'personal', id: 1 } },
] as const)('$tool audit failures', ({ tool, method, args }) => {
  const accepted = { status: 'sent', messageId: '<accepted@example.test>' };
  const smtp = vi.fn();
  let client: Client;
  let server: ReturnType<typeof createServer>;

  beforeEach(async () => {
    smtp.mockReset().mockResolvedValue(accepted);
    const service = { [method]: smtp } as unknown as SmtpService;
    server = createServer();
    registerSendTools(server, service, { globalMb: 25, forAccount: () => 25 });
    registerDraftTools(server, {} as ImapService, service);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'audit-outcome-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    vi.spyOn(fs, 'open').mockResolvedValue({ close: vi.fn() } as unknown as FileHandle);
    vi.spyOn(fs, 'appendFile').mockRejectedValue(new Error('EACCES'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await client.close();
    await server.close();
  });

  it('does not submit when the audit log cannot be opened', async () => {
    vi.mocked(fs.open).mockRejectedValue(new Error('EACCES'));
    const result = await client.callTool({ name: tool, arguments: args });
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('No SMTP submission attempted.') }],
    });
    expect(smtp).not.toHaveBeenCalled();
  });

  it('keeps the Message-ID and warns if auditing fails after SMTP accepts', async () => {
    const result = await client.callTool({ name: tool, arguments: args });
    expect(result.isError).not.toBe(true);
    expect(result).toMatchObject({
      content: [{ text: expect.stringMatching(/<accepted@example\.test>[\s\S]+audit log/) }],
    });
    expect(smtp).toHaveBeenCalledOnce();
    expect(fs.open).toHaveBeenCalledBefore(smtp);
  });

  it('preserves the SMTP error even if writing the audit log also fails', async () => {
    smtp.mockRejectedValue(new Error('SMTP 550 recipient rejected'));
    const result = await client.callTool({ name: tool, arguments: args });
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('SMTP 550 recipient rejected') }],
    });
    expect(smtp).toHaveBeenCalledOnce();
  });
});
