// Text extraction for one uploaded version. It runs right after the upload (or retry) request has
// answered, on Vercel inside waitUntil, as the same user: row-level security applies here too.
import { get } from "@vercel/blob";
import { tx } from "./db.ts";
import { extractPages, type Kind, unsearchablePages, UserError } from "./files.ts";

/** The bytes of a private blob. */
export async function readBlob(pathname: string): Promise<Buffer> {
  const result = await get(pathname, { access: "private", useCache: false });
  if (result?.statusCode !== 200) throw new Error("blob not found");
  return Buffer.from(await new Response(result.stream).arrayBuffer());
}

/** Never throws: a failure is recorded on the version, where the user sees it and can retry. */
export async function processVersion(versionId: string, userId: string, file?: Buffer): Promise<void> {
  const started = Date.now();
  try {
    // Claim it: only one request processes a version, even if two start at once.
    const { rows } = await tx(
      (c) =>
        c.query(
          `update document_versions set status = 'processing', progress = 0, error = null, started_at = now()
           where id = $1 and status = 'queued'
           returning document_id, kind, storage_path`,
          [versionId],
        ),
      userId,
    );
    const job: { document_id: string; kind: Kind; storage_path: string } | undefined = rows[0];
    if (!job) return;

    const pages = await extractPages(file ?? (await readBlob(job.storage_path)), job.kind, (done, total) =>
      tx(
        (c) => c.query("update document_versions set progress = $2 where id = $1", [versionId, Math.floor((done / total) * 100)]),
        userId,
      ),
    );

    // Coverage: only PDFs have real pages. Other formats fail only if they hold no text at all.
    const unsearchable = job.kind === "pdf" ? unsearchablePages(pages) : [];
    if (job.kind === "pdf" && unsearchable.length === pages.length)
      throw new UserError("No readable text. This looks like a scanned PDF, and OCR isn't supported yet.");
    if (job.kind !== "pdf" && !pages[0].trim()) throw new UserError("This file has no readable text.");

    await tx(async (c) => {
      await c.query("delete from pages where version_id = $1", [versionId]); // a retry starts clean
      await c.query(
        `insert into pages (version_id, owner_id, page_number, text)
         select $1, $2, n::int, t from unnest($3::text[]) with ordinality as p(t, n)`,
        [versionId, userId, pages],
      );
      await c.query(
        `update document_versions
         set status = $2, progress = 100, page_count = $3, unsearchable_pages = $4, processed_at = now()
         where id = $1`,
        [versionId, unsearchable.length ? "ready_with_warnings" : "ready", job.kind === "pdf" ? pages.length : null, unsearchable],
      );
      // Search switches to this version in the same transaction that marks it ready.
      await c.query("update documents set current_version_id = $2 where id = $1", [job.document_id, versionId]);
    }, userId);
    console.log(`version ${versionId} processed in ${Date.now() - started} ms`);
  } catch (e) {
    // Log ids and the error only — never document text.
    console.error(`version ${versionId} failed`, e instanceof UserError ? e.message : e);
    const message = e instanceof UserError ? e.message : "Processing failed unexpectedly. Try again.";
    await tx(
      (c) => c.query("update document_versions set status = 'failed', error = $2 where id = $1", [versionId, message]),
      userId,
    ).catch((e2) => console.error(`version ${versionId}: could not record the failure`, e2));
  }
}
