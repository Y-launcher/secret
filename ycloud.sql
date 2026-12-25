create table public.ycloud_keys (
  user_id uuid primary key default auth.uid() references auth.users on delete cascade,
  wrapped text not null check (length(wrapped) < 500));
create table public.ycloud_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  data text not null check (length(data) < 200000));
create index on public.ycloud_items (user_id);
alter table public.ycloud_keys enable row level security;
alter table public.ycloud_items enable row level security;
revoke all on public.ycloud_keys, public.ycloud_items from anon, authenticated;
grant select, insert on public.ycloud_keys to authenticated;
grant select, insert, update, delete on public.ycloud_items to authenticated;
create policy own_key on public.ycloud_keys for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy own_items on public.ycloud_items for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
