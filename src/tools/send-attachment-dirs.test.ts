import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import registerSendTools from './send.tool.js';

vi.mock('../safety/audit.js', () => ({ default: { log: vi.fn() } }));

type Handler = (params: Record<string, unknown>) => Promise<{ isError?: boolean }>;

// prepareAttachments is covered on its own; this guards the wiring, since a
// tool that forgets to pass the directories would silently be unrestricted.
describe('attachment_dirs in the send tools', () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'send-dirs-'));
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it.each(['send_email', 'reply_email'])('%s refuses a file outside', async (tool) => {
    const outside = join(base, 'secret.txt');
    writeFileSync(outside, 'x');
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool: (name: string, _config: unknown, handler: Handler) => {
        handlers.set(name, handler);
      },
    };
    const smtp = { sendEmail: vi.fn(), replyToEmail: vi.fn() };
    registerSendTools(server as never, smtp as never, {
      globalMb: 25,
      forAccount: () => 25,
      attachmentDirs: [join(base, 'outbox')],
    });

    const result = await handlers.get(tool)!({
      account: 'test',
      to: ['a@example.com'],
      subject: 's',
      emailId: '1',
      body: 'b',
      attachments: [outside],
    });

    expect(result.isError).toBe(true);
    expect(smtp.sendEmail).not.toHaveBeenCalled();
    expect(smtp.replyToEmail).not.toHaveBeenCalled();
  });
});
