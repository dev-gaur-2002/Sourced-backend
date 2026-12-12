-- Run once in the Supabase SQL editor, on a new project. Replace the app role's password at the
-- bottom in the editor, never in this file. Accounts live in Supabase Auth (auth.users).
-- ponytail: no migration tool yet; reset as the README says until there is data worth keeping.

create table documents (
  id                 uuid primary key default gen_random_uuid(),
  owner_id           uuid not null references auth.users on delete cascade, -- deleting an account deletes its data
  name               text not null,
  current_version_id uuid, -- the version search uses; set only when a version reaches ready
  created_at         timestamptz not null default now(),
  unique (id, owner_id)
);

create table document_versions (
  id                 uuid primary key default gen_random_uuid(),
  document_id        uuid not null,
  owner_id           uuid not null,
  version_number     int not null default 1,
  filename           text not null,
  kind               text not null check (kind in ('pdf', 'docx', 'txt', 'md')),
  size_bytes         bigint not null,
  sha256             text not null,
  storage_path       text not null, -- Vercel Blob pathname (private): files/<owner>/<uuid>
  status             text not null default 'queued'
                     check (status in ('queued', 'processing', 'ready', 'ready_with_warnings', 'failed')),
  progress           int not null default 0,
  error              text,
  started_at         timestamptz not null default now(), -- current attempt; a stale one is marked failed, to retry
  page_count         int,
  unsearchable_pages int[] not null default '{}',
  created_at         timestamptz not null default now(),
  processed_at       timestamptz,
  unique (owner_id, sha256),          -- duplicate detection, per user only
  unique (document_id, version_number),
  unique (id, owner_id),
  -- a version can only belong to a document with the same owner
  foreign key (document_id, owner_id) references documents (id, owner_id) on delete cascade
);

alter table documents add foreign key (current_version_id) references document_versions on delete set null;

create table pages (
  version_id  uuid not null,
  owner_id    uuid not null,
  page_number int not null,
  text        text not null,
  primary key (version_id, page_number),
  foreign key (version_id, owner_id) references document_versions (id, owner_id) on delete cascade
);

-- Row-level security: the api role only ever sees rows owned by app.user_id,
-- which db.ts sets per transaction. Unset or empty => null => zero rows.
alter table documents enable row level security;
alter table document_versions enable row level security;
alter table pages enable row level security;

create policy owner_only on documents
  using (owner_id = nullif(current_setting('app.user_id', true), '')::uuid)
  with check (owner_id = nullif(current_setting('app.user_id', true), '')::uuid);
create policy owner_only on document_versions
  using (owner_id = nullif(current_setting('app.user_id', true), '')::uuid)
  with check (owner_id = nullif(current_setting('app.user_id', true), '')::uuid);
create policy owner_only on pages
  using (owner_id = nullif(current_setting('app.user_id', true), '')::uuid)
  with check (owner_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- The API's role. Not the table owner, so RLS applies to every query.
create role app login password 'REPLACE-ME'; -- openssl rand -hex 24
grant usage on schema public to app;
grant select, insert, update, delete on all tables in schema public to app;

-- Supabase serves the public schema over its Data API to anyone holding the publishable key, which
-- the browser has. This app never uses that API: take away its roles' access.
revoke all on all tables in schema public from anon, authenticated;
