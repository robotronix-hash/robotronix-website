-- =====================================================================
-- ROBOTRONIX CLUB — SUPABASE DATABASE + STORAGE + SECURITY SETUP
-- Run this once in Supabase -> SQL Editor -> New Query
-- =====================================================================

-- 1. Gallery Photos Table
create table if not exists public.gallery_photos (
    id text primary key,
    title text not null,
    event text not null,
    date text default '',
    caption text default '',
    url text not null,
    storage_path text default '',
    created_at timestamptz not null default now()
);

-- 2. Club State Table (stores Team Directory JSON)
create table if not exists public.club_state (
    key text primary key,
    value jsonb not null,
    updated_at timestamptz not null default now()
);

-- 3. Enable Row-Level Security (RLS) & Table Grants
grant usage on schema public to anon, authenticated;
grant select on public.gallery_photos to anon, authenticated;
grant insert, update, delete on public.gallery_photos to authenticated;
grant select on public.club_state to anon, authenticated;
grant insert, update, delete on public.club_state to authenticated;

alter table public.gallery_photos enable row level security;
alter table public.club_state enable row level security;

-- Public read access for website visitors
drop policy if exists "Public read gallery" on public.gallery_photos;
create policy "Public read gallery"
on public.gallery_photos for select
using (true);

drop policy if exists "Public read club_state" on public.club_state;
create policy "Public read club_state"
on public.club_state for select
using (true);

-- Authenticated admin-only write access
drop policy if exists "Admin write gallery" on public.gallery_photos;
create policy "Admin write gallery"
on public.gallery_photos for all
using (auth.role() = 'authenticated')
with check (auth.role() = 'authenticated');

drop policy if exists "Admin write club_state" on public.club_state;
create policy "Admin write club_state"
on public.club_state for all
using (auth.role() = 'authenticated')
with check (auth.role() = 'authenticated');

-- 4. Public Storage Bucket for Event & Profile Photos (JPG/PNG/WebP, max 8 MB)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
    'club-media',
    'club-media',
    true,
    8388608,
    array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
set public = true,
    file_size_limit = 8388608,
    allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

-- Public read for bucket objects
drop policy if exists "Public view club-media" on storage.objects;
create policy "Public view club-media"
on storage.objects for select
using (bucket_id = 'club-media');

-- Authenticated admin upload/update/delete for bucket objects
drop policy if exists "Admin manage club-media" on storage.objects;
create policy "Admin manage club-media"
on storage.objects for all
using (bucket_id = 'club-media' and auth.role() = 'authenticated')
with check (bucket_id = 'club-media' and auth.role() = 'authenticated');
