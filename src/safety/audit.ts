/**
 * Audit logger — append-only JSON Lines log for all write operations.
 *
 * Logs are stored at the XDG data directory:
 *   ~/.local/share/email-mcp/audit.log
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import { xdg } from '../config/xdg.js';

import type { AuditEntry } from '../types/index.js';

const AUDIT_LOG_PATH = path.join(xdg.data, 'audit.log');

/** Fields redacted from audit params to protect sensitive data. */
const REDACTED_FIELDS = new Set([
  'password',
  'body',
  'bodyText',
  'bodyHtml',
  'content_base64',
  // Verification secrets — never let a caught OTP/magic link reach the audit log.
  'code',
  'link',
]);

function redactParams(params: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  Object.entries(params).forEach(([key, value]) => {
    if (REDACTED_FIELDS.has(key)) {
      cleaned[key] = '[REDACTED]';
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      cleaned[key] = redactParams(value as Record<string, unknown>);
    } else {
      cleaned[key] = value;
    }
  });
  return cleaned;
}

async function ensureLogDir(): Promise<void> {
  await fs.mkdir(path.dirname(AUDIT_LOG_PATH), { recursive: true });
}

/** Refuse SMTP submission if we cannot open the audit log for append. */
async function checkWritable(): Promise<void> {
  try {
    await ensureLogDir();
    const file = await fs.open(AUDIT_LOG_PATH, 'a', 0o600);
    await file.close();
  } catch (error) {
    throw new Error('Cannot open the audit log for writing. No SMTP submission attempted.', {
      cause: error,
    });
  }
}

/**
 * Append a single audit entry to the log file.
 * Creates the directory and file if they don't exist.
 */
async function log(
  tool: string,
  account: string,
  params: Record<string, unknown>,
  result: 'ok' | 'error',
  error?: string,
): Promise<void> {
  await ensureLogDir();

  const entry: AuditEntry = {
    ts: new Date().toISOString(),
    tool,
    account,
    params: redactParams(params),
    result,
    ...(error ? { error } : {}),
  };

  const line = `${JSON.stringify(entry)}\n`;
  await fs.appendFile(AUDIT_LOG_PATH, line, 'utf-8');
}

/** An audit failure must not replace a known SMTP result or its original error. */
async function logWithWarning(...args: Parameters<typeof log>): Promise<string> {
  try {
    await log(...args);
    return '';
  } catch {
    return '\n⚠️ Could not write the audit log.';
  }
}

const audit = { log, checkWritable, logWithWarning, AUDIT_LOG_PATH } as const;

export default audit;
