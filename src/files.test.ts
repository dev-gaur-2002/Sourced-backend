import assert from "node:assert/strict";
import { test } from "node:test";
import { detectType, extractPages, formatPageRanges, ownsBlobPath, UserError, unsearchablePages, validate } from "./files.ts";

/** Minimal valid PDF; an empty string makes a page with no text layer. */
export function makePdf(pageTexts: string[]): Buffer {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pageTexts.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${pageTexts.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (const [i, t] of pageTexts.entries()) {
    const content = t ? `BT /F1 12 Tf 72 720 Td (${t}) Tj ET` : "";
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  }
  let out = "%PDF-1.4\n";
  const offsets = objs.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const rejects = (fn: () => unknown, message: RegExp) =>
  assert.rejects(async () => fn(), (e: unknown) => e instanceof UserError && message.test(e.message));

test("detectType trusts bytes, not the extension", async () => {
  assert.equal(detectType(makePdf(["hi"]), "report.PDF"), "pdf");
  assert.equal(detectType(makePdf(["hi"]), "mislabelled.txt"), "pdf");
  assert.equal(detectType(Buffer.from("# Title"), "notes.md"), "md");
  assert.equal(detectType(Buffer.from("plain"), "notes.txt"), "txt");
  await rejects(() => detectType(Buffer.from("MZ\x90\x00"), "setup.pdf"), /Unsupported/);
  await rejects(() => detectType(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), "locked.docx"), /password-protected or damaged/);
  await rejects(() => detectType(Buffer.from("x"), "old.doc"), /\.docx/);
  await rejects(() => detectType(Buffer.alloc(0), "empty.txt"), /empty/);
});

test("validate rejects empty, non-UTF-8 and broken files", async () => {
  await rejects(() => validate(Buffer.from("  \n\t "), "txt"), /empty/);
  await rejects(() => validate(Buffer.from([0xff, 0xfe, 0x41, 0x00]), "txt"), /UTF-8/);
  await rejects(() => validate(Buffer.from("%PDF-1.4 garbage"), "pdf"), /damaged/);
  await rejects(() => validate(makePdf(Array(501).fill("x")), "pdf"), /501 pages. The limit is 500/);
  assert.deepEqual(await validate(makePdf(["one", "two"]), "pdf"), { pageCount: 2 });
});

test("extractPages returns per-page text and flags pages without a text layer", async () => {
  const pages = await extractPages(makePdf(["First page with text", "", "Third page with text"]), "pdf", async () => {});
  assert.deepEqual(pages, ["First page with text", "", "Third page with text"]);
  assert.deepEqual(unsearchablePages(pages), [2]);
});

test("formatPageRanges", () => {
  assert.equal(formatPageRanges([3, 7, 8, 9]), "3, 7–9");
  assert.equal(formatPageRanges([1]), "1");
  assert.equal(formatPageRanges([1, 2, 4, 5, 6, 10]), "1–2, 4–6, 10");
});

test("upload paths stay inside the user's own folder", () => {
  const me = "11111111-1111-4111-8111-111111111111";
  const other = "22222222-2222-4222-8222-222222222222";
  const file = "33333333-3333-4333-8333-333333333333";
  assert.ok(ownsBlobPath(me, `files/${me}/${file}`));
  assert.ok(!ownsBlobPath(me, `files/${other}/${file}`));
  assert.ok(!ownsBlobPath(me, `files/${me}/../${other}/${file}`));
  assert.ok(!ownsBlobPath(me, `files/${me}/${file}/x`));
  assert.ok(!ownsBlobPath(me, `files/${me}/`));
  assert.ok(!ownsBlobPath("", `files//${file}`));
});
