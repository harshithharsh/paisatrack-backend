import { inflateRawSync } from 'node:zlib';

/** Files the chat accepts. Anything else is refused before it reaches the AI provider. */
export const ATTACHMENT_TYPES = ['png', 'jpg', 'jpeg', 'txt', 'pdf', 'docx'] as const;
export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
/** Text files and Word documents are sent as text, cut to this many characters. */
export const MAX_TEXT_CHARS = 60_000;

export class AttachmentError extends Error {}

export interface IncomingAttachment {
  name: string;
  /** The file's bytes, base64. */
  data: string;
}

export type ReadAttachment =
  | { name: string; kind: 'image'; mediaType: 'image/png' | 'image/jpeg'; data: string }
  | { name: string; kind: 'pdf'; data: string }
  | { name: string; kind: 'text'; text: string };

const starts = (b: Buffer, ...bytes: number[]) => bytes.every((v, i) => b[i] === v);

/** One file out of a zip (a .docx is a zip). Returns null when it isn't there or the zip is malformed. */
function unzipEntry(buf: Buffer, wanted: string): Buffer | null {
  // The directory of files sits at the end, after an "end of central directory" record.
  let end = buf.length - 22;
  const stop = Math.max(0, buf.length - 22 - 65_535);
  while (end >= stop && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < stop) return null;
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    if (buf.toString('utf8', p + 46, p + 46 + nameLen) === wanted) {
      if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) return null;
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      if (method === 0) return data;
      // The output limit stops a tiny file that unpacks into gigabytes.
      return method === 8 ? inflateRawSync(data, { maxOutputLength: 20 * 1024 * 1024 }) : null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

/** The words of a Word document: paragraphs as lines, table cells separated by tabs. */
export function docxText(buf: Buffer): string | null {
  let xml: string;
  try {
    const entry = unzipEntry(buf, 'word/document.xml');
    if (!entry) return null;
    xml = entry.toString('utf8');
  } catch {
    return null;
  }
  return xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const clip = (text: string) => (text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n\n[The rest of this file was cut off because it is too long.]` : text);

/**
 * Checks each file and turns it into what the AI can read. The type is decided by the file's name AND its
 * contents, so a renamed file of another kind is refused. Throws AttachmentError with a message for the user.
 */
export function readAttachments(list: IncomingAttachment[]): ReadAttachment[] {
  if (list.length > MAX_FILES) throw new AttachmentError(`Attach at most ${MAX_FILES} files at a time.`);
  let total = 0;
  return list.map(({ name, data }) => {
    const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
    if (!(ATTACHMENT_TYPES as readonly string[]).includes(ext)) {
      throw new AttachmentError(`“${name}” can’t be attached. Only PNG, JPG, TXT, PDF and DOCX files are allowed.`);
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new AttachmentError(`“${name}” didn’t upload properly. Try attaching it again.`);
    const buf = Buffer.from(data, 'base64');
    if (buf.length === 0) throw new AttachmentError(`“${name}” is empty.`);
    if (buf.length > MAX_FILE_BYTES) throw new AttachmentError(`“${name}” is too big. Each file can be up to 4 MB.`);
    total += buf.length;
    if (total > MAX_TOTAL_BYTES) throw new AttachmentError('Those files are too big together. Attach up to 8 MB at a time.');
    const wrong = () => new AttachmentError(`“${name}” isn’t a real ${ext.toUpperCase()} file, so it was blocked.`);

    if (ext === 'png') {
      if (!starts(buf, 0x89, 0x50, 0x4e, 0x47)) throw wrong();
      return { name, kind: 'image', mediaType: 'image/png', data };
    }
    if (ext === 'jpg' || ext === 'jpeg') {
      if (!starts(buf, 0xff, 0xd8, 0xff)) throw wrong();
      return { name, kind: 'image', mediaType: 'image/jpeg', data };
    }
    if (ext === 'pdf') {
      if (buf.subarray(0, 1024).indexOf('%PDF-') < 0) throw wrong();
      return { name, kind: 'pdf', data };
    }
    if (ext === 'docx') {
      const text = starts(buf, 0x50, 0x4b, 0x03, 0x04) ? docxText(buf) : null;
      if (text === null) throw wrong();
      if (!text) throw new AttachmentError(`“${name}” has no text in it.`);
      return { name, kind: 'text', text: clip(text) };
    }
    // .txt: must be readable text, not a binary file with a .txt name.
    const text = buf.toString('utf8').replace(/^﻿/, '');
    if (buf.includes(0) || text.includes('�')) throw wrong();
    if (!text.trim()) throw new AttachmentError(`“${name}” is empty.`);
    return { name, kind: 'text', text: clip(text) };
  });
}

const asText = (a: Extract<ReadAttachment, { kind: 'text' }>) => `Attached file “${a.name}”:\n<file>\n${a.text}\n</file>`;
/** What stays in the conversation in place of an image or PDF once its turn is over. */
export const READ_EARLIER = '[A file was attached here and read in that turn. It is no longer attached; ask the user to attach it again if you need it.]';

/** The user's message for Claude: the files first, then what they typed. */
export function claudeContent(text: string, files: ReadAttachment[]): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  for (const f of files) {
    if (f.kind === 'text') blocks.push({ type: 'text', text: asText(f) });
    else {
      blocks.push({ type: 'text', text: `Attached file “${f.name}”:` });
      blocks.push(f.kind === 'image'
        ? { type: 'image', source: { type: 'base64', media_type: f.mediaType, data: f.data } }
        : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.data } });
    }
  }
  return [...blocks, { type: 'text', text }];
}

/** The same for Gemini. */
export function geminiParts(text: string, files: ReadAttachment[]): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  for (const f of files) {
    if (f.kind === 'text') parts.push({ text: asText(f) });
    else {
      parts.push({ text: `Attached file “${f.name}”:` });
      parts.push({ inlineData: { mimeType: f.kind === 'image' ? f.mediaType : 'application/pdf', data: f.data } });
    }
  }
  return [...parts, { text }];
}

/**
 * The conversation as it goes back to the browser: images and PDFs are replaced by a short note, so the chat
 * saved in the browser stays small and a file isn't sent (and paid for) again with every later message.
 */
export function withoutFileData<T extends { role: string; content?: unknown; parts?: unknown }>(messages: T[]): T[] {
  return messages.map((m) => {
    if (m.role !== 'user') return m;
    if (Array.isArray(m.content)) {
      return { ...m, content: (m.content as { type?: string }[]).map((b) => (b.type === 'image' || b.type === 'document' ? { type: 'text', text: READ_EARLIER } : b)) };
    }
    if (Array.isArray(m.parts)) {
      return { ...m, parts: (m.parts as Record<string, unknown>[]).map((p) => (p.inlineData ? { text: READ_EARLIER } : p)) };
    }
    return m;
  });
}
