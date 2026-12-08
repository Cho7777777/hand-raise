-- 거수 퀴즈 · Supabase 스키마
-- Supabase 콘솔 > SQL Editor 에 통째로 붙여 넣고 한 번 실행하세요. (다시 실행해도 안전합니다)
--
-- 보안 모델
--   * 테이블은 누구나 "읽기"만 가능하고, 쓰기는 아래 함수(RPC)로만 가능합니다.
--   * 라운드 열기·마감, 횟수 변경, 팀 삭제, 초기화는 PIN 을 서버에서 검증합니다.
--   * PIN 은 game_secret 테이블에만 있고 브라우저에서는 읽을 수 없습니다. (빌드 결과물에도 들어가지 않습니다)
--   * PIN 을 8번 틀리면 60초간 잠깁니다.

-- ───────────── 테이블 ─────────────

create table if not exists game (
  id int primary key default 1 check (id = 1),
  max_raises int not null default 3 check (max_raises between 0 and 99),
  round_id int not null default 0,
  round_status text not null default 'closed' check (round_status in ('open', 'closed')),
  winner_team_id text,
  refunded boolean not null default false
);
insert into game (id) values (1) on conflict (id) do nothing;

create table if not exists teams (
  id text primary key check (char_length(id) between 1 and 40),
  name text not null check (char_length(name) between 1 and 12),
  used int not null default 0 check (used >= 0)
);

create table if not exists game_secret (
  id int primary key default 1 check (id = 1),
  pin text not null,
  fail_count int not null default 0,
  locked_until timestamptz
);
-- 처음 한 번만 들어갑니다. 반드시 아래 README 안내대로 PIN 을 바꾸세요.
insert into game_secret (id, pin) values (1, '0000') on conflict (id) do nothing;

-- ───────────── 권한: 읽기만 공개 ─────────────

alter table game enable row level security;
alter table teams enable row level security;
alter table game_secret enable row level security;

drop policy if exists "game readable" on game;
create policy "game readable" on game for select to anon, authenticated using (true);
drop policy if exists "teams readable" on teams;
create policy "teams readable" on teams for select to anon, authenticated using (true);
-- game_secret 에는 정책이 없으므로 anon 은 읽을 수도 쓸 수도 없습니다.

revoke all on game, teams, game_secret from anon, authenticated;
grant select on game, teams to anon, authenticated;

-- ───────────── 내부 함수 ─────────────

-- PIN 검증. 통과하면 null, 아니면 'bad-pin' | 'locked' 를 반환합니다.
-- (예외를 던지면 실패 횟수 기록이 롤백되므로 값을 반환합니다)
create or replace function _check_pin(p_pin text) returns text
language plpgsql security definer set search_path = public as $$
declare
  s game_secret%rowtype;
begin
  select * into s from game_secret where id = 1 for update;
  if s.locked_until is not null and s.locked_until > now() then
    return 'locked';
  end if;
  if p_pin is not null and p_pin = s.pin then
    update game_secret set fail_count = 0, locked_until = null where id = 1;
    return null;
  end if;
  if s.fail_count + 1 >= 8 then
    update game_secret set fail_count = 0, locked_until = now() + interval '60 seconds' where id = 1;
  else
    update game_secret set fail_count = fail_count + 1 where id = 1;
  end if;
  return 'bad-pin';
end $$;

-- ───────────── 참가자 함수 ─────────────

create or replace function join_team(p_name text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_name text;
  v_id text;
begin
  v_name := left(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), 12);
  if v_name = '' then
    return jsonb_build_object('ok', false, 'reason', 'empty-name');
  end if;
  v_id := lower(v_name);
  if not exists (select 1 from teams where id = v_id) then
    if (select count(*) from teams) >= 60 then
      return jsonb_build_object('ok', false, 'reason', 'too-many-teams');
    end if;
    insert into teams (id, name) values (v_id, v_name) on conflict (id) do nothing;
  end if;
  return jsonb_build_object('ok', true, 'team_id', v_id);
end $$;

-- 거수. game 행을 잠그고 처리하므로 동시에 들어와도 첫 요청 하나만 성공합니다.
create or replace function raise_hand(p_team_id text, p_round_id int) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  g game%rowtype;
  t teams%rowtype;
begin
  select * into g from game where id = 1 for update;
  select * into t from teams where id = p_team_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no-team');
  end if;
  if g.round_status <> 'open' then
    return jsonb_build_object('ok', false, 'reason', 'closed');
  end if;
  if g.round_id <> p_round_id then
    return jsonb_build_object('ok', false, 'reason', 'stale-round');
  end if;
  if g.max_raises - t.used <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'no-remaining');
  end if;
  update teams set used = used + 1 where id = p_team_id;
  update game set round_status = 'closed', winner_team_id = p_team_id, refunded = false where id = 1;
  return jsonb_build_object('ok', true);
end $$;

-- ───────────── 관리자 함수 (모두 PIN 필요) ─────────────

create or replace function admin_verify(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v text;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function admin_open_round(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v text;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  update game
     set round_id = round_id + 1, round_status = 'open', winner_team_id = null, refunded = false
   where id = 1;
  return jsonb_build_object('ok', true);
end $$;

create or replace function admin_close_round(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v text;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  update game set round_status = 'closed' where id = 1;
  return jsonb_build_object('ok', true);
end $$;

-- 팀당 총 횟수 변경. used 는 건드리지 않으므로 남은 횟수만 다시 계산됩니다.
create or replace function admin_set_max_raises(p_pin text, p_value int) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v text;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  update game set max_raises = least(99, greatest(0, coalesce(p_value, 3))) where id = 1;
  return jsonb_build_object('ok', true);
end $$;

create or replace function admin_refund_winner(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v text;
  g game%rowtype;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  select * into g from game where id = 1 for update;
  if g.winner_team_id is not null and not g.refunded
     and exists (select 1 from teams where id = g.winner_team_id and used > 0) then
    update teams set used = used - 1 where id = g.winner_team_id;
    update game set refunded = true where id = 1;
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function admin_remove_team(p_pin text, p_team_id text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v text;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  delete from teams where id = p_team_id;
  update game set winner_team_id = null where id = 1 and winner_team_id = p_team_id;
  return jsonb_build_object('ok', true);
end $$;

-- 팀은 남기고 사용 횟수와 라운드만 처음으로.
create or replace function admin_reset_usage(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v text;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  update teams set used = 0 where true;
  update game set round_id = 0, round_status = 'closed', winner_team_id = null, refunded = false where id = 1;
  return jsonb_build_object('ok', true);
end $$;

-- 팀 목록까지 모두 지우고 처음부터. (팀당 횟수 설정은 유지)
create or replace function admin_reset_all(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v text;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  delete from teams where true;
  update game set round_id = 0, round_status = 'closed', winner_team_id = null, refunded = false where id = 1;
  return jsonb_build_object('ok', true);
end $$;

-- ───────────── 함수 실행 권한 ─────────────
-- 기본값은 모두에게 열려 있으므로 먼저 닫고, 필요한 함수만 엽니다.

revoke execute on function
  _check_pin(text), join_team(text), raise_hand(text, int),
  admin_verify(text), admin_open_round(text), admin_close_round(text),
  admin_set_max_raises(text, int), admin_refund_winner(text), admin_remove_team(text, text),
  admin_reset_usage(text), admin_reset_all(text)
from public, anon, authenticated;

grant execute on function
  join_team(text), raise_hand(text, int),
  admin_verify(text), admin_open_round(text), admin_close_round(text),
  admin_set_max_raises(text, int), admin_refund_winner(text), admin_remove_team(text, text),
  admin_reset_usage(text), admin_reset_all(text)
to anon, authenticated;

-- ───────────── 실시간 ─────────────

do $$
begin
  alter publication supabase_realtime add table game;
exception when duplicate_object then null;
end $$;

do $$
begin
  alter publication supabase_realtime add table teams;
exception when duplicate_object then null;
end $$;
