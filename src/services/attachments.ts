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

import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';

import type { AttachmentMeta } from '../types/index.js';

/** An attachment request: a bare path, or a path with inline/cid metadata. */
export interface AttachmentInput {
  path: string;
  /** Override the filename shown to the recipient (default: basename). */
  filename?: string;
  /** Content-ID — the HTML body references the file as src="cid:<cid>". */
  cid?: string;
  /** Explicit MIME type when the extension would misdetect. */
  contentType?: string;
}

export interface PreparedAttachment {
  filename: string;
  path: string;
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

/** True when `target` lies strictly below `root` (both already real paths). */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolve a path and require it to live below one of the allowed directories.
 *
 * Both sides go through realpath, so `..` segments and symlinks pointing out
 * of the directory are judged by where they lead. The resolved path is
 * returned and used for the send, so the transport opens the file that was
 * checked. A missing file and a file outside the directories give the same
 * error: otherwise the message would reveal which files exist elsewhere.
 */
async function resolveInAllowedDirs(path: string, roots: string[]): Promise<string> {
  const real = await realpath(path).catch(() => undefined);
  if (real === undefined || !roots.some((root) => isInside(root, real))) {
    throw new Error(
      `Attachment not found in an allowed directory: ${path}. ` +
        `Only files below [settings.send] attachment_dirs can be attached.`,
    );
  }
  return real;
}

/**
 * @param allowedDirs When non-empty, only files below these directories may be
 *   attached. A configured directory that does not exist allows nothing.
 */
export async function prepareAttachments(
  paths: (string | AttachmentInput)[],
  maxTotalMb: number,
  allowedDirs: readonly string[] = [],
): Promise<PreparedAttachments> {
  const attachments: PreparedAttachment[] = [];
  const restricted = allowedDirs.length > 0;
  const roots = (
    await Promise.all(allowedDirs.map(async (dir) => realpath(dir).catch(() => undefined)))
  ).filter((dir) => dir !== undefined);

  for (const entry of paths) {
    const spec = typeof entry === 'string' ? { path: entry } : entry;
    const path = restricted ? await resolveInAllowedDirs(spec.path, roots) : spec.path;
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(path);
    } catch {
      throw new Error(`Attachment not found: ${spec.path}`);
    }
    if (!info.isFile()) {
      throw new Error(`Attachment is not a file: ${spec.path}`);
    }
    attachments.push({
      filename: spec.filename ?? basename(spec.path),
      path,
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
