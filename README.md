# Sourced-backend

The API and database schema for [Sourced](https://github.com/dev-gaur-2002/Sourced). It runs on Vercel, with Supabase for the Postgres database and for accounts (email and password only) and private Vercel Blob storage for files.

| Piece | Where |
|---|---|
| API | Express 5 (`src/server.ts`), its own Vercel project. Connects to Postgres as the `app` role, so row-level security applies to every query. |
| Processing | `src/processing.ts`. Runs right after an upload or retry request answers, on Vercel inside `waitUntil`, as the same user. No separate worker. |
| Database | Supabase Postgres, through its transaction pooler. `db/schema.sql`. |
| Accounts | Supabase Auth. The browser signs in; the API checks the access token (`src/auth.ts`). |
| Files | Private Vercel Blob, at `files/<user id>/<uuid>`. The browser uploads straight to it; the API checks the file and deletes it if rejected. |

The web app ([Sourced](https://github.com/dev-gaur-2002/Sourced)) is a second Vercel project that forwards `/api/*` here.

## Set up

**Supabase** (a new project):
1. In the SQL editor, paste `db/schema.sql`, replace `REPLACE-ME` with a new password (`openssl rand -hex 24`), and run it. Don't save the password into the file.
2. Authentication → Providers → Email: keep it on and set the minimum password length to 8. Turn off the other sign-in methods.
3. Authentication → URL Configuration: set the Site URL to the web app's address, so confirmation emails link back to it.
4. Optional: turn off the Data API (Project Settings → Data API). The app doesn't use it, and the schema already removes its access to the tables.

New projects sign tokens with an asymmetric key, which `src/auth.ts` needs. An older project still on the legacy JWT secret has to switch under Project Settings → JWT Keys.

**Vercel:**
1. Import this repo as a project. Vercel detects Express; no build settings needed.
2. Storage → Create a Blob store (private) and connect it to this project. That sets `BLOB_READ_WRITE_TOKEN`.
3. Add `DATABASE_URL`, `DATABASE_CA_CERT` and `SUPABASE_URL` as described in `.env.example`.
4. Set up the web project as its README says, with `API_URL` pointing at this project's production URL.

Reset the database after a schema change (there's no migration tool yet). This deletes all documents; accounts stay. Run it in the SQL editor, then run `db/schema.sql` again:

```sql
drop table if exists pages, document_versions, documents cascade;
revoke usage on schema public from app;
drop role app;
```

## Develop

Node 24 runs the TypeScript files directly; there is no build step. Copy `.env.example` to `.env`; a second free Supabase project keeps development data apart.

```sh
npm run dev         # API on http://localhost:4000; run the web app's dev server next to it
npm test            # file checks, page extraction, upload paths
npm run typecheck
```
