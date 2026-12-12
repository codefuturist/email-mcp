import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeBase64Content, describeAttachments, prepareAttachments } from './attachments.js';

// download_attachment's own description tells the model to get partIds from
// get_email, and partId is the ONLY selector that works for inline cid images:
// those usually carry no name parameter, so extractAttachments falls back to
// 'unnamed' and several of them collide. Until this rendered partId, the
// documented workflow could not be followed at all.
describe('describeAttachments', () => {
  it('names the part id so download_attachment can address it', () => {
    expect(
      describeAttachments([
        { filename: 'report.pdf', mimeType: 'application/pdf', size: 2048, partId: '2' },
      ]),
    ).toBe('report.pdf (application/pdf, 2 KB, partId 2)');
  });

  it('distinguishes several unnamed inline images by part id and cid', () => {
    const line = describeAttachments([
      {
        filename: 'unnamed',
        mimeType: 'image/png',
        size: 900,
        partId: '2',
        contentId: 'logo@x',
        inline: true,
      },
      {
        filename: 'unnamed',
        mimeType: 'image/jpeg',
        size: 1024,
        partId: '3',
        contentId: 'hero@x',
        inline: true,
      },
    ]);
    expect(line).toContain('partId 2');
    expect(line).toContain('partId 3');
    expect(line).toContain('cid:logo@x');
    expect(line).toContain('cid:hero@x');
    expect(line).toContain('inline');
  });

  it('omits the part id when the server supplied none', () => {
    expect(describeAttachments([{ filename: 'a.txt', mimeType: 'text/plain', size: 10 }])).toBe(
      'a.txt (text/plain, 10 B)',
    );
  });

  it('joins several attachments with a comma', () => {
    expect(
      describeAttachments([
        { filename: 'a.pdf', mimeType: 'application/pdf', size: 10, partId: '2' },
        { filename: 'b.pdf', mimeType: 'application/pdf', size: 20, partId: '3' },
      ]),
    ).toBe('a.pdf (application/pdf, 10 B, partId 2), b.pdf (application/pdf, 20 B, partId 3)');
  });

  it('returns an empty string for no attachments', () => {
    expect(describeAttachments([])).toBe('');
  });
});

describe('prepareAttachments', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'att-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('stats each file and reports filename and byte size', async () => {
    const p = join(dir, 'report.pdf');
    writeFileSync(p, Buffer.alloc(1234));

    const result = await prepareAttachments([p], 25);

    expect(result.attachments).toEqual([{ filename: 'report.pdf', path: p, size: 1234 }]);
    expect(result.totalBytes).toBe(1234);
  });

  it('accepts object entries with cid, contentType, and a filename override', async () => {
    const p = join(dir, 'logo.png');
    writeFileSync(p, Buffer.alloc(10));

    const result = await prepareAttachments(
      [{ path: p, cid: 'logo@x', contentType: 'image/png', filename: 'brand.png' }],
      25,
    );

    expect(result.attachments).toEqual([
      { filename: 'brand.png', path: p, size: 10, cid: 'logo@x', contentType: 'image/png' },
    ]);
  });

  it('rejects a missing file with a clear error naming the path', async () => {
    const missing = join(dir, 'nope.txt');
    await expect(prepareAttachments([missing], 25)).rejects.toThrow(missing);
  });

  it('rejects when the base64-encoded total exceeds the cap, listing each file with its size', async () => {
    // 900_000 raw bytes -> ~1_200_000 encoded > 1 MB cap, while raw alone would pass.
    const p = join(dir, 'big.bin');
    writeFileSync(p, Buffer.alloc(900_000));

    await expect(prepareAttachments([p], 1)).rejects.toThrow(/big\.bin.*879\.?\d*\s*KB/s);
    await expect(prepareAttachments([p], 1)).rejects.toThrow(/1\s*MB/);
  });

  it('sums sizes across multiple files against the cap', async () => {
    const a = join(dir, 'a.bin');
    const b = join(dir, 'b.bin');
    writeFileSync(a, Buffer.alloc(500_000));
    writeFileSync(b, Buffer.alloc(500_000));

    await expect(prepareAttachments([a, b], 1)).rejects.toThrow(/a\.bin[\s\S]*b\.bin/);
    const ok = await prepareAttachments([a, b], 25);
    expect(ok.totalBytes).toBe(1_000_000);
  });

  it('rejects a directory path', async () => {
    await expect(prepareAttachments([dir], 25)).rejects.toThrow(/not a file/i);
  });
});

describe('inline base64 attachments', () => {
  it('decodes the content and reports the decoded byte size', async () => {
    const content = Buffer.from('hello attachment world');
    const result = await prepareAttachments(
      [{ filename: 'note.txt', contentBase64: content.toString('base64') }],
      25,
    );

    expect(result.attachments).toEqual([{ filename: 'note.txt', content, size: content.length }]);
    expect(result.totalBytes).toBe(content.length);
    // The wire size follows the same base64 math as a path attachment.
    expect(result.totalEncodedBytes).toBe(Math.ceil(content.length / 3) * 4);
  });

  it('keeps cid and contentType for inline entries', async () => {
    const content = Buffer.from('png');
    const result = await prepareAttachments(
      [
        {
          filename: 'logo.png',
          contentBase64: content.toString('base64'),
          cid: 'logo@x',
          contentType: 'image/png',
        },
      ],
      25,
    );

    expect(result.attachments).toEqual([
      { filename: 'logo.png', content, size: 3, cid: 'logo@x', contentType: 'image/png' },
    ]);
  });

  it('mixes path and inline attachments and sums both against the cap', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'att-b64-'));
    try {
      const p = join(tmp, 'on-disk.bin');
      writeFileSync(p, Buffer.alloc(1_000));
      const inline = Buffer.alloc(500);

      const result = await prepareAttachments(
        [p, { filename: 'inline.bin', contentBase64: inline.toString('base64') }],
        25,
      );

      expect(result.attachments).toEqual([
        { filename: 'on-disk.bin', path: p, size: 1_000 },
        { filename: 'inline.bin', content: inline, size: 500 },
      ]);
      expect(result.totalBytes).toBe(1_500);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('counts inline bytes toward the same base64-encoded cap', async () => {
    // 900_000 raw bytes -> ~1_200_000 encoded > 1 MB cap, while raw alone would pass.
    const contentBase64 = Buffer.alloc(900_000).toString('base64');

    await expect(prepareAttachments([{ filename: 'big.bin', contentBase64 }], 1)).rejects.toThrow(
      /big\.bin.*879\.?\d*\s*KB/s,
    );

    const ok = await prepareAttachments([{ filename: 'big.bin', contentBase64 }], 25);
    expect(ok.totalBytes).toBe(900_000);
  });

  it('rejects an empty base64 payload', async () => {
    await expect(
      prepareAttachments([{ filename: 'empty.bin', contentBase64: '' }], 25),
    ).rejects.toThrow(/empty base64/i);
  });

  it('rejects characters outside the base64 alphabet, naming the file', async () => {
    await expect(
      prepareAttachments(
        [{ filename: 'bad.bin', contentBase64: `${Buffer.from('ok').toString('base64')}!!` }],
        25,
      ),
    ).rejects.toThrow(/bad\.bin[\s\S]*outside the base64 alphabet/);
  });

  it('rejects truncated base64 whose length is not a multiple of 4', async () => {
    await expect(
      prepareAttachments(
        [
          {
            filename: 'cut.bin',
            contentBase64: Buffer.from('abcd').toString('base64').slice(0, -2),
          },
        ],
        25,
      ),
    ).rejects.toThrow(/cut\.bin[\s\S]*not a multiple of 4/);
  });

  it('rejects non-canonical base64 with stray bits after padding', async () => {
    // 'qq==' decodes, but re-encodes to 'qq==' only when the trailing bits are
    // zero; flip them and the round-trip check must catch it.
    await expect(
      prepareAttachments([{ filename: 'lazy.bin', contentBase64: 'qg==' }], 25),
    ).resolves.toBeTruthy();
    await expect(
      prepareAttachments([{ filename: 'stray.bin', contentBase64: 'qr==' }], 25),
    ).rejects.toThrow(/stray\.bin[\s\S]*not canonical base64/);
  });

  it('ignores whitespace so wrapped base64 still decodes', async () => {
    const content = Buffer.from('wrapped content');
    const wrapped = content
      .toString('base64')
      .replace(/(.{4})/g, '$1\n')
      .trim();

    const result = await prepareAttachments([{ filename: 'w.txt', contentBase64: wrapped }], 25);
    expect(result.attachments[0]).toEqual({ filename: 'w.txt', content, size: content.length });
  });
});

describe('decodeBase64Content', () => {
  it('passes valid padded base64 through unchanged', () => {
    const value = Buffer.from('exact').toString('base64');
    expect(decodeBase64Content(value, 'a.txt').toString()).toBe('exact');
  });
});
