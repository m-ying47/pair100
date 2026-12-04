-- ============================================================
--  两个人 App · Supabase 初始化脚本
--  用法：Supabase 控制台 → SQL Editor → New query → 全选粘贴 → Run
--  可以重复执行（都用了 if not exists / or replace）
-- ============================================================

begin;

-- ---------- 1. 空间（两个人的小屋） ----------
create table if not exists public.spaces (
  id         uuid primary key default gen_random_uuid(),
  code       text unique not null,          -- 邀请码，6 位
  created_at timestamptz not null default now()
);

-- ---------- 2. 成员（谁在这个小屋里） ----------
create table if not exists public.members (
  space_id  uuid not null references public.spaces(id) on delete cascade,
  user_id   uuid not null references auth.users(id) on delete cascade,
  slot      int  not null default 1,        -- 1 = 建屋的人，2 = 加入的人
  name      text not null default '',
  emoji     text not null default '🐻',
  since     date,
  joined_at timestamptz not null default now(),
  primary key (space_id, user_id)
);

-- ---------- 0. 小工具：判断"我是不是这个空间的人" ----------
create or replace function public.is_member(s uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.members m
    where m.space_id = s and m.user_id = auth.uid()
  );
$$;

-- ---------- 3. 清单条目 ----------
create table if not exists public.items (
  space_id uuid not null references public.spaces(id) on delete cascade,
  id       text not null,                   -- 'i1' / 'c1699...'
  n        int,
  title    text,
  descr    text,
  sec      int,
  dur      text,
  cost     text,
  upd      timestamptz not null default now(),
  del      boolean not null default false,
  primary key (space_id, id)
);

-- ---------- 4. 两个勾 ----------
create table if not exists public.checks (
  space_id uuid not null references public.spaces(id) on delete cascade,
  item_id  text not null,
  user_id  uuid not null,
  at       timestamptz,
  upd      timestamptz not null default now(),
  del      boolean not null default false,
  primary key (space_id, item_id, user_id)
);

-- ---------- 5. 写给自己的一句话（私密） ----------
create table if not exists public.notes (
  space_id uuid not null references public.spaces(id) on delete cascade,
  item_id  text not null,
  user_id  uuid not null,
  note     text,
  upd      timestamptz not null default now(),
  primary key (space_id, item_id, user_id)
);

-- ---------- 6. 日记（私密） ----------
create table if not exists public.entries (
  space_id uuid not null references public.spaces(id) on delete cascade,
  id       text not null,
  user_id  uuid not null,
  date     date,
  at       timestamptz,
  body     text,
  mood     text,
  photos   jsonb not null default '[]'::jsonb,
  item_id  text,
  upd      timestamptz not null default now(),
  del      boolean not null default false,
  primary key (space_id, id)
);

-- ---------- 7. 开启行级权限 ----------
alter table public.spaces  enable row level security;
alter table public.members enable row level security;
alter table public.items   enable row level security;
alter table public.checks  enable row level security;
alter table public.notes   enable row level security;
alter table public.entries enable row level security;

-- spaces：只有成员能看到自己的空间；登录用户可以新建
drop policy if exists spaces_read  on public.spaces;
drop policy if exists spaces_write on public.spaces;
create policy spaces_read  on public.spaces for select using (public.is_member(id));


-- members：能看到同屋的人；只能写自己那行
drop policy if exists members_read on public.members;
drop policy if exists members_self on public.members;
create policy members_read on public.members for select using (public.is_member(space_id));
create policy members_self on public.members for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- items / checks：同屋的人都能读写（清单是共有的）
drop policy if exists items_rw   on public.items;
drop policy if exists checks_rw  on public.checks;
create policy items_rw  on public.items  for all
  using (public.is_member(space_id)) with check (public.is_member(space_id));
drop policy if exists checks_read on public.checks;
create policy checks_read on public.checks for select to authenticated using (public.is_member(space_id));
create policy checks_rw on public.checks for all to authenticated
  using (user_id = auth.uid() and public.is_member(space_id))
  with check (user_id = auth.uid() and public.is_member(space_id));

-- notes / entries：只有自己那几行（数据库层面就拦住，不是前端藏起来）
drop policy if exists notes_self   on public.notes;
drop policy if exists entries_self on public.entries;
create policy notes_self   on public.notes   for all
  using (user_id = auth.uid()) with check (user_id = auth.uid() and public.is_member(space_id));
create policy entries_self on public.entries for all
  using (user_id = auth.uid()) with check (user_id = auth.uid() and public.is_member(space_id));

-- ---------- 8. 建房 / 加入 ----------
-- 建房：随机 6 位邀请码
create or replace function public.create_space(p_name text, p_emoji text, p_since date)
returns table (space_id uuid, code text)
language plpgsql
security definer
set search_path = public
as $$
declare
  sid  uuid;
  cd   text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;

  loop
    cd := upper(substr(md5(random()::text), 1, 6));
    begin
      insert into public.spaces (code) values (cd) returning id into sid;
      exit;
    exception when unique_violation then
      -- 撞码了就再来一次
    end;
  end loop;

  insert into public.members (space_id, user_id, slot, name, emoji, since)
  values (sid, auth.uid(), 1, coalesce(p_name, ''), coalesce(p_emoji, '🐻'), p_since);

  return query select sid, cd;
end;
$$;

-- 加入：输邀请码
create or replace function public.join_space(p_code text, p_name text, p_emoji text)
returns table (space_id uuid, code text)
language plpgsql
security definer
set search_path = public
as $$
declare
  sid uuid;
  cd  text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;

  select s.id, s.code into sid, cd
  from public.spaces s where upper(s.code) = upper(trim(p_code)) for update;

  if sid is null then raise exception 'code not found'; end if;

  if not exists (select 1 from public.members m where m.space_id = sid and m.user_id = auth.uid())
     and (select count(*) from public.members m where m.space_id = sid) >= 2 then
    raise exception 'room is full';
  end if;

  insert into public.members (space_id, user_id, slot, name, emoji)
  values (sid, auth.uid(), 2, coalesce(p_name, ''), coalesce(p_emoji, '🐰'))
  on conflict on constraint members_pkey do update
    set name = excluded.name, emoji = excluded.emoji;

  return query select sid, cd;
end;
$$;

grant execute on function public.create_space(text, text, date) to authenticated;
grant execute on function public.join_space(text, text, text)  to authenticated;

revoke all on public.spaces, public.members from public, anon, authenticated;
grant select on public.spaces, public.members to authenticated;
grant update (name, emoji, since) on public.members to authenticated;
grant select, insert, update on public.items, public.checks, public.notes, public.entries to authenticated;
revoke execute on function public.create_space(text,text,date), public.join_space(text,text,text), public.is_member(uuid) from public, anon;
grant execute on function public.is_member(uuid) to authenticated;

-- ---------- 9. 实时同步（可选，但建议开着） ----------
-- 两张表变了，另一台手机能马上收到
do $$
begin
  begin
    alter publication supabase_realtime add table public.checks;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.entries;
  exception when duplicate_object then null;
  end;
end $$;

commit;
