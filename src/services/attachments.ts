/**
 * Outbound attachment preparation — pure, no MCP or SMTP dependency.
 *
 * Stats every file BEFORE anything is read into memory, and enforces the
 * configured cap against the base64-ENCODED size (raw × 4/3), because that is
 * what the SMTP server actually receives; a 20 MB file inside a 25 MB limit
 * still bounces as ~27 MB on the wire. Rejections list every file with its
 * size so the caller can see exactly what to trim instead of decoding an
 * opaque SMTP 552 later.
 */

import { stat } from 'node:fs/promises';
import { basename } from 'node:path';

import type { AttachmentMeta } from '../types/index.js';

/**
 * An attachment request: a bare path, or a path with inline/cid metadata.
 * The object form embeds images in HTML mail via <img src="cid:...">.
 */
export interface PathAttachmentInput {
  path: string;
  /** Override the filename shown to the recipient (default: basename). */
  filename?: string;
  /** Content-ID — the HTML body references the file as src="cid:<cid>". */
  cid?: string;
  /** Explicit MIME type when the extension would misdetect. */
  contentType?: string;
}

/**
 * Inline form: the bytes travel in the tool call as base64, so the send never
 * touches the filesystem; the bytes are decoded here and handed to the transport.
 */
export interface Base64AttachmentInput {
  filename: string;
  /** The file's content, base64-encoded (standard alphabet, padded). */
  contentBase64: string;
  cid?: string;
  contentType?: string;
}

export type AttachmentInput = PathAttachmentInput | Base64AttachmentInput;

export interface PreparedAttachment {
  filename: string;
  /** File on disk — set for path inputs; the transport reads it at send time. */
  path?: string;
  /** Decoded bytes — set for inline base64 inputs; handed to the transport as-is. */
  content?: Buffer;
  /** Raw byte count (decoded for inline inputs) before base64 wire encoding. */
  size: number;
  cid?: string;
  contentType?: string;
}

export interface PreparedAttachments {
  attachments: PreparedAttachment[];
  totalBytes: number;
  totalEncodedBytes: number;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Render an email's attachment list for a tool response.
 *
 * The part id is the point. `download_attachment` accepts a filename or a
 * partId and tells the caller to read partIds from `get_email`, but nothing
 * ever printed them — and for the case the docs single out, inline `cid:`
 * images, the filename selector cannot work at all: such parts rarely carry a
 * name parameter, so extractAttachments falls back to 'unnamed' and every one
 * of them collides. The cid is shown for the same reason, since that is what
 * an `<img src="cid:…">` in the body refers to.
 */
export function describeAttachments(attachments: AttachmentMeta[]): string {
  return attachments
    .map((a) => {
      const facts = [a.mimeType, formatSize(a.size)];
      if (a.partId !== undefined) facts.push(`partId ${a.partId}`);
      if (a.inline) facts.push(a.contentId ? `inline cid:${a.contentId}` : 'inline');
      else if (a.contentId) facts.push(`cid:${a.contentId}`);
      return `${a.filename} (${facts.join(', ')})`;
    })
    .join(', ');
}

/**
 * Decode an inline attachment's base64 strictly: Buffer.from(value, 'base64')
 * silently drops invalid characters, so check alphabet, length, and round-trip.
 */
export function decodeBase64Content(value: string, filename: string): Buffer {
  const compact = value.replace(/\s+/g, '');
  if (compact.length === 0) {
    throw new Error(`Attachment "${filename}" has empty base64 content.`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new Error(
      `Attachment "${filename}" contains characters outside the base64 alphabet — ` +
        `expected A-Z, a-z, 0-9, +, / and = padding (whitespace is ignored).`,
    );
  }
  if (compact.length % 4 !== 0) {
    throw new Error(
      `Attachment "${filename}" has truncated base64 — its length (${compact.length} characters) ` +
        `is not a multiple of 4, so the content is incomplete.`,
    );
  }
  const decoded = Buffer.from(compact, 'base64');
  if (decoded.toString('base64') !== compact) {
    throw new Error(
      `Attachment "${filename}" is not canonical base64 — the re-encoded bytes do not match ` +
        `the input, which means stray bits are set after the padding.`,
    );
  }
  return decoded;
}

export async function prepareAttachments(
  paths: (string | AttachmentInput)[],
  maxTotalMb: number,
): Promise<PreparedAttachments> {
  const attachments: PreparedAttachment[] = [];

  for (const entry of paths) {
    const spec = typeof entry === 'string' ? { path: entry } : entry;
    if ('contentBase64' in spec) {
      const content = decodeBase64Content(spec.contentBase64, spec.filename);
      attachments.push({
        filename: spec.filename,
        content,
        size: content.length,
        ...(spec.cid ? { cid: spec.cid } : {}),
        ...(spec.contentType ? { contentType: spec.contentType } : {}),
      });
      continue;
    }
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(spec.path);
    } catch {
      throw new Error(`Attachment not found: ${spec.path}`);
    }
    if (!info.isFile()) {
      throw new Error(`Attachment is not a file: ${spec.path}`);
    }
    attachments.push({
      filename: spec.filename ?? basename(spec.path),
      path: spec.path,
      size: info.size,
      ...(spec.cid ? { cid: spec.cid } : {}),
      ...(spec.contentType ? { contentType: spec.contentType } : {}),
    });
  }

  const totalBytes = attachments.reduce((sum, a) => sum + a.size, 0);
  const totalEncodedBytes = Math.ceil(totalBytes / 3) * 4; // base64 wire size

  const maxBytes = maxTotalMb * 1024 * 1024;
  if (totalEncodedBytes > maxBytes) {
    const table = attachments.map((a) => `  - ${a.filename}: ${formatSize(a.size)}`).join('\n');
    throw new Error(
      `Attachments exceed the ${maxTotalMb} MB send limit: ` +
        `${formatSize(totalBytes)} raw ≈ ${formatSize(totalEncodedBytes)} base64-encoded.\n${table}\n` +
        `Raise [settings.send] max_attachment_mb (or MCP_EMAIL_SEND_MAX_ATTACHMENT_MB in env mode) if the provider allows more.`,
    );
  }

  return { attachments, totalBytes, totalEncodedBytes };
}
