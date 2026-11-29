/**
 * MCP tools: save_draft, send_draft
 */

import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import audit from '../safety/audit.js';

import type ImapService from '../services/imap.service.js';
import type SmtpService from '../services/smtp.service.js';
import type { SentCopyResult } from '../types/index.js';
import { quoteOriginalAsHtml, quoteOriginalAsText } from '../utils/quote.js';

/** See send.tool.ts's identical helper — kept local to avoid a cross-tool-file import. */
function sentCopyNote(sentCopy: SentCopyResult | undefined): string {
  if (sentCopy?.kind === 'filed') return ` Filed a copy in "${sentCopy.path}".`;
  if (sentCopy?.kind === 'failed') return ` Could not file a copy in Sent: ${sentCopy.error}`;
  return '';
}

export default function registerDraftTools(
  server: McpServer,
  imapService: ImapService,
  smtpService: SmtpService,
): void {
  // ---------------------------------------------------------------------------
  // save_draft
  // ---------------------------------------------------------------------------
  server.registerTool(
    'save_draft',
    {
      title: 'Save draft',
      description:
        'Save an email draft to the Drafts folder. Compose over time, then use send_draft to send it. Use list_emails with the Drafts mailbox to see saved drafts. Pass quote_email_id to have the original message quoted below the body, the same way reply_email does.',
      inputSchema: z.object({
        account: z.string().describe('Account name from list_accounts'),
        to: z
          .array(z.string().email())
          .default([])
          .describe('Recipient email addresses (can be empty for drafts)'),
        subject: z.string().describe('Email subject'),
        body: z.string().describe('Email body content'),
        cc: z.array(z.string().email()).optional().describe('CC recipients'),
        bcc: z.array(z.string().email()).optional().describe('BCC recipients'),
        html: z.boolean().default(false).describe('Send as HTML (default: plain text)'),
        in_reply_to: z.string().optional().describe('Message-ID for threading (from get_email)'),
        references: z
          .array(z.string())
          .optional()
          .describe(
            'Full References chain for threading (original references plus its Message-ID)',
          ),
        quote_email_id: z
          .string()
          .optional()
          .describe(
            'Email ID of a message to quote. Its text is appended below the body with the same "On DATE, NAME wrote:" block reply_email uses',
          ),
        quote_mailbox: z
          .string()
          .optional()
          .describe('Mailbox holding the message named by quote_email_id (default: INBOX)'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({
      account,
      to,
      subject,
      body,
      cc,
      bcc,
      html,
      in_reply_to: inReplyTo,
      references,
      quote_email_id: quoteEmailId,
      quote_mailbox: quoteMailbox,
    }) => {
      try {
        let draftBody = body;

        // Same quoting helpers reply_email uses, so a draft and a real reply
        // carry byte-identical quoted blocks.
        if (quoteEmailId) {
          const original = await imapService.getEmail(account, quoteEmailId, quoteMailbox);
          draftBody += html ? quoteOriginalAsHtml(original) : quoteOriginalAsText(original);
        }

        const result = await imapService.saveDraft(account, {
          to,
          subject,
          body: draftBody,
          cc,
          bcc,
          html,
          inReplyTo,
          references,
        });

        await audit.log('save_draft', account, { to, subject }, 'ok');

        return {
          content: [
            {
              type: 'text' as const,
              text: `📝 Draft saved (ID: ${result.id}, folder: ${result.mailbox}).`,
            },
          ],
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await audit.log('save_draft', account, { to, subject }, 'error', errMsg);
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to save draft: ${errMsg}`,
            },
          ],
        };
      }
    },
  );

  // ---------------------------------------------------------------------------
  // send_draft
  // ---------------------------------------------------------------------------
  server.registerTool(
    'send_draft',
    {
      title: 'Send draft',
      description:
        'Send an existing draft email and remove it from Drafts. The draft is fetched, sent via SMTP, then deleted. Use list_emails with the Drafts mailbox to find draft IDs.',
      inputSchema: z.object({
        account: z.string().describe('Account name from list_accounts'),
        id: z.coerce
          .number()
          .int()
          .describe('Draft email UID (from list_emails on Drafts mailbox)'),
        mailbox: z.string().optional().describe('Drafts folder path (auto-detected if omitted)'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ account, id, mailbox }) => {
      try {
        const result = await smtpService.sendDraft(account, id, mailbox);

        await audit.log('send_draft', account, { id, mailbox }, 'ok');

        return {
          content: [
            {
              type: 'text' as const,
              text: `✅ Draft sent (Message-ID: ${result.messageId}). ${
                result.sentCopy?.kind === 'failed'
                  ? 'Draft kept (the Sent-copy APPEND failed).'
                  : 'Draft removed from folder.'
              }${sentCopyNote(result.sentCopy)}`,
            },
          ],
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await audit.log('send_draft', account, { id, mailbox }, 'error', errMsg);
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to send draft: ${errMsg}`,
            },
          ],
        };
      }
    },
  );
}
