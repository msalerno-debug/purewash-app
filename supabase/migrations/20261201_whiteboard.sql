-- Whiteboard: lists (data.kind='list') and notes (data.kind='note') for the owner and office.
-- A note with data.private = true is visible only to the person who wrote it (created_by).
create table public.board (
  id text primary key,
  data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid(),
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid()
);
alter table public.board enable row level security;
create or replace function public.board_guard() returns trigger language plpgsql set search_path = public as $$
begin
  if TG_OP = 'INSERT' then new.created_by := auth.uid(); new.created_at := now();
  else new.created_by := old.created_by; new.created_at := old.created_at; end if;
  new.updated_at := now(); new.updated_by := auth.uid();
  return new;
end $$;
revoke all on function public.board_guard() from public, anon, authenticated;
create trigger board_guard before insert or update on public.board for each row execute function public.board_guard();
create policy "office reads board" on public.board for select to authenticated
  using (my_role() in ('owner','office') and (coalesce(data->>'private','false') <> 'true' or created_by = auth.uid()));
create policy "office adds to board" on public.board for insert to authenticated with check (my_role() in ('owner','office'));
create policy "office changes board" on public.board for update to authenticated
  using (my_role() in ('owner','office') and (coalesce(data->>'private','false') <> 'true' or created_by = auth.uid()))
  with check (my_role() in ('owner','office') and (coalesce(data->>'private','false') <> 'true' or created_by = auth.uid()));
create policy "office removes from board" on public.board for delete to authenticated
  using (my_role() in ('owner','office') and (coalesce(data->>'private','false') <> 'true' or created_by = auth.uid()));
alter publication supabase_realtime add table public.board;
insert into public.board (id, data) values
  ('list-pipeline', '{"kind":"list","name":"Pipeline","order":1}'),
  ('list-billing',  '{"kind":"list","name":"Billing reminders","order":2}'),
  ('list-notes',    '{"kind":"list","name":"Notes","order":3}');
