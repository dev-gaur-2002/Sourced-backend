// File checks and text extraction. Shared by the API (checks at upload) and the worker (extraction).
import { extname } from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
// Loaded up front so pdfjs runs it in-process. Otherwise pdfjs imports it from a computed path at runtime,
// which Vercel's bundler can't see, and every PDF fails on Vercel.
import "pdfjs-dist/legacy/build/pdf.worker.mjs";
import mammoth from "mammoth";

export const MAX_BYTES = 50 * 1024 * 1024;
export const MAX_PAGES = 500;
// ponytail: naive "no text layer" test; check for image paint ops to tell scanned pages from blank ones
const MIN_PAGE_CHARS = 10;

export type Kind = "pdf" | "docx" | "txt" | "md";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * Uploads live in Blob storage at files/<userId>/<uuid>. Anything else is refused: another user's
 * folder, or "..", which the storage URL would resolve into someone else's folder.
 */
export function ownsBlobPath(userId: string, pathname: string): boolean {
  return new RegExp(`^files/${UUID}/${UUID}$`).test(pathname) && pathname.startsWith(`files/${userId}/`);
}

/** A failure the user can act on. Its message is shown in the UI as-is. */
export class UserError extends Error {}

/** Decide the type from the file's bytes, using the extension only to tell DOCX/TXT/MD apart. */
export function detectType(buf: Buffer, filename: string): Kind {
  const ext = extname(filename).toLowerCase().slice(1);
  if (buf.length === 0) throw new UserError("This file is empty.");
  if (buf.subarray(0, 1024).includes("%PDF-")) return "pdf";
  if (ext === "docx") {
    const isZip = buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    if (isZip && buf.includes("word/document.xml")) return "docx";
    throw new UserError("This Word file can't be opened. It may be password-protected or damaged.");
  }
  if (ext === "doc") throw new UserError("Old .doc files aren't supported. Save it as .docx and upload again.");
  if (ext === "txt" || ext === "md" || ext === "markdown") return ext === "txt" ? "txt" : "md";
  throw new UserError("Unsupported file type. Upload PDF, DOCX, TXT or Markdown files.");
}

function decodeText(buf: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new UserError("This text file isn't UTF-8. Re-save it as UTF-8 and upload again.");
  }
  if (text.includes("\0")) throw new UserError("This text file isn't UTF-8. Re-save it as UTF-8 and upload again.");
  return text;
}

async function openPdf(buf: Buffer) {
  // pdfjs >= 6 has no eval code path, so untrusted PDFs can't run script during parsing
  const task = getDocument({ data: new Uint8Array(buf), verbosity: 0 });
  try {
    return { task, doc: await task.promise };
  } catch (e) {
    await task.destroy();
    if (e instanceof Error && e.name === "PasswordException")
      throw new UserError("This PDF is password-protected. Remove the password and upload again.");
    throw new UserError("This PDF is damaged or can't be read.");
  }
}

/** Upload-time checks. Throws UserError; returns the page count for PDFs. */
export async function validate(buf: Buffer, kind: Kind): Promise<{ pageCount: number | null }> {
  if (buf.length > MAX_BYTES) throw new UserError("This file is larger than 50 MB.");
  if (kind === "pdf") {
    const { task, doc } = await openPdf(buf);
    const pageCount = doc.numPages;
    await task.destroy();
    if (pageCount === 0) throw new UserError("This PDF has no pages.");
    if (pageCount > MAX_PAGES) throw new UserError(`This PDF has ${pageCount} pages. The limit is ${MAX_PAGES}.`);
    return { pageCount };
  }
  if (kind === "txt" || kind === "md") {
    if (!decodeText(buf).trim()) throw new UserError("This file is empty.");
  }
  return { pageCount: null };
}

/** Text of each page (one entry for non-PDF formats). Postgres text can't hold NUL, so it's stripped. */
export async function extractPages(
  buf: Buffer,
  kind: Kind,
  onProgress: (done: number, total: number) => Promise<unknown>,
): Promise<string[]> {
  const clean = (s: string) => s.replaceAll("\0", "");
  if (kind === "txt" || kind === "md") return [clean(decodeText(buf))];
  if (kind === "docx") {
    try {
      return [clean((await mammoth.extractRawText({ buffer: buf })).value)];
    } catch {
      throw new UserError("This Word file couldn't be read. It may be damaged.");
    }
  }
  const { task, doc } = await openPdf(buf);
  try {
    const pages: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      pages.push(clean(content.items.map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : "") : "")).join("")));
      page.cleanup();
      if (i % 10 === 0) await onProgress(i, doc.numPages);
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

/** 1-based page numbers whose text layer is missing or near-empty. */
export function unsearchablePages(pages: string[]): number[] {
  return pages.flatMap((t, i) => (t.replace(/\s/g, "").length < MIN_PAGE_CHARS ? [i + 1] : []));
}

/** [3, 7, 8, 9] -> "3, 7–9" */
export function formatPageRanges(pages: number[]): string {
  const ranges: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    const start = pages[i];
    while (pages[i + 1] === pages[i] + 1) i++;
    ranges.push(start === pages[i] ? `${start}` : `${start}–${pages[i]}`);
  }
  return ranges.join(", ");
}
