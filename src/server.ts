import { createHash, randomUUID } from "node:crypto";
import { del } from "@vercel/blob";
import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { waitUntil } from "@vercel/functions";
import express, { type NextFunction, type Request, type Response } from "express";
import { requireUser } from "./auth.ts";
import { tx } from "./db.ts";
import { detectType, formatPageRanges, MAX_BYTES, ownsBlobPath, UserError, validate } from "./files.ts";
import { processVersion, readBlob } from "./processing.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const app = express();
app.disable("x-powered-by");
app.use(express.json());

// ---------- documents ----------

// Upload, step 1: a short-lived token that lets the browser put one file straight into private Blob
// storage (Vercel caps function requests at 4.5 MB), only at a new path in the user's own folder.
app.post("/api/uploads", requireUser, async (req, res) => {
  const userId: string = res.locals.userId;
  try {
    const result = await handleUpload({
      body: req.body as HandleUploadBody,
      request: req,
      onBeforeGenerateToken: async (pathname) => {
        if (!ownsBlobPath(userId, pathname)) throw new Error("path outside the user's folder");
        return { maximumSizeInBytes: MAX_BYTES }; // and overwriting an existing file stays off
      },
    });
    res.json(result);
  } catch (e) {
    console.error("upload token refused:", (e as Error).message); // paths hold ids only, never file names
    res.status(400).json({ error: "Upload failed. Try again." });
  }
});

// Upload, step 2: the browser reports the stored file. It gets the same checks as before; a file
// that fails them is deleted from storage.
app.post("/api/documents", requireUser, async (req, res) => {
  const userId: string = res.locals.userId;
  const pathname = String(req.body?.pathname ?? "");
  const name = String(req.body?.name ?? "").trim().slice(0, 255);
  if (!ownsBlobPath(userId, pathname) || !name) return res.status(400).json({ error: "No file received." });

  let keepFile = false;
  try {
    // ponytail: whole file in memory (≤ 50 MB); pdfjs needs the bytes anyway. Stream if memory gets tight.
    const buf = await readBlob(pathname);
    const kind = detectType(buf, name);
    const { pageCount } = await validate(buf, kind);
    const sha256 = createHash("sha256").update(buf).digest("hex");

    const result = await tx(async (c) => {
      // RLS limits this to the user's own files: duplicates are per user, never across users.
      const dup = await c.query(
        `select d.name, v.storage_path from document_versions v join documents d on d.id = v.document_id
         where v.sha256 = $1`,
        [sha256],
      );
      if (dup.rows[0]) {
        keepFile = dup.rows[0].storage_path === pathname; // the same upload reported twice: the file is in use
        return { duplicateOf: dup.rows[0].name as string };
      }
      const { rows } = await c.query("insert into documents (owner_id, name) values ($1, $2) returning id", [userId, name]);
      const versionId = randomUUID();
      await c.query(
        `insert into document_versions (id, document_id, owner_id, filename, kind, size_bytes, sha256, storage_path, page_count)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [versionId, rows[0].id, userId, name, kind, buf.length, sha256, pathname, pageCount],
      );
      return { id: rows[0].id as string, versionId };
    }, userId);

    if ("duplicateOf" in result) return res.status(409).json({ error: `Already uploaded as ${result.duplicateOf}` });
    keepFile = true;
    res.status(201).json({ id: result.id });
    waitUntil(processVersion(result.versionId, userId, buf));
  } catch (e) {
    if (e instanceof UserError) return res.status(422).json({ error: e.message });
    if ((e as { code?: string }).code === "23505") {
      // A concurrent request stored the same file, possibly at this very path: leave the file alone.
      // ponytail: so the same file uploaded twice at once can leave one unused blob; sweep them if that shows up
      keepFile = true;
      return res.status(409).json({ error: "This file is already uploaded." });
    }
    throw e;
  } finally {
    if (!keepFile) await del(pathname).catch((e) => console.error("could not delete a rejected upload:", (e as Error).message));
  }
});

app.get("/api/documents", requireUser, async (_req, res) => {
  const { rows } = await tx(async (c) => {
    // Vercel stops a function after at most 800 s, so an attempt still unfinished after 15 minutes was cut off.
    await c.query(
      `update document_versions set status = 'failed', error = 'Processing took too long. Try again.'
       where status in ('queued', 'processing') and started_at < now() - interval '15 minutes'`,
    );
    return c.query(`
      select d.id, d.name, v.version_number as "version", v.created_at as "uploadedAt",
             v.page_count as "pageCount", v.status, v.progress, v.error, v.unsearchable_pages as "unsearchablePages"
      from documents d
      join lateral (
        select * from document_versions where document_id = d.id order by version_number desc limit 1
      ) v on true
      order by v.created_at desc`);
  }, res.locals.userId);
  res.json(
    rows.map(({ unsearchablePages, ...doc }) => ({
      ...doc,
      warnings: unsearchablePages.length
        ? [`${unsearchablePages.length === 1 ? "Page" : "Pages"} ${formatPageRanges(unsearchablePages)} not searchable`]
        : [],
    })),
  );
});

app.post("/api/documents/:id/retry", requireUser, async (req, res) => {
  const id = String(req.params.id);
  if (!UUID.test(id)) return res.status(404).end();
  const userId: string = res.locals.userId;
  const { rows } = await tx(
    (c) =>
      c.query(
        `update document_versions set status = 'queued', progress = 0, error = null, started_at = now()
         where document_id = $1 and status = 'failed' returning id`,
        [id],
      ),
    userId,
  );
  if (!rows.length) return res.status(404).end();
  res.status(204).end();
  for (const v of rows) waitUntil(processVersion(v.id, userId));
});

// ---------- errors ----------

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  // Log the error only: never request bodies, document text or questions.
  console.error(err);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

// On Vercel the exported app runs as a function; anywhere else, listen on a port.
if (!process.env.VERCEL) {
  const port = Number(process.env.PORT ?? 4000);
  app.listen(port, () => console.log(`api listening on ${port}`));
}

export default app;
