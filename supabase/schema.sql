-- 거수 퀴즈 · Supabase 스키마
-- Supabase 콘솔 > SQL Editor 에 통째로 붙여 넣고 한 번 실행하세요. (다시 실행해도 안전합니다)
-- 이전 버전을 이미 실행했다면 같은 방법으로 다시 실행하면 새 구조로 바뀝니다. (PIN 과 팀 목록은 유지됩니다)
--
-- 한 라운드의 흐름
--   * 라운드가 열려 있는 동안 팀은 한 번씩 손들 수 있고, 손든 순서대로 줄(raises)이 만들어집니다.
--   * 가장 먼저 손든 팀이 '답변 중'이 되며 이때 횟수가 1 차감됩니다.
--   * 관리자가 오답 처리하면 다음 순서의 팀이 '답변 중'이 되고(차감), 정답 처리하면 라운드가 끝납니다.
--
-- 보안 모델
--   * 테이블은 누구나 "읽기"만 가능하고, 쓰기는 아래 함수(RPC)로만 가능합니다.
--   * 라운드 열기·마감, 정답·오답 처리, 횟수 변경, 팀 삭제, 초기화는 PIN 을 서버에서 검증합니다.
--   * PIN 은 game_secret 테이블에만 있고 브라우저에서는 읽을 수 없습니다. (빌드 결과물에도 들어가지 않습니다)
--   * PIN 을 8번 틀리면 60초간 잠깁니다.

-- ───────────── 테이블 ─────────────

create table if not exists game (
  id int primary key default 1 check (id = 1),
  max_raises int not null default 3 check (max_raises between 0 and 99),
  round_id int not null default 0,
  round_status text not null default 'closed' check (round_status in ('open', 'closed'))
);
insert into game (id) values (1) on conflict (id) do nothing;
-- 이전 버전에서 쓰던 열 (줄(raises) 테이블로 대체됨)
alter table game drop column if exists winner_team_id;
alter table game drop column if exists refunded;

create table if not exists teams (
  id text primary key check (char_length(id) between 1 and 40),
  name text not null check (char_length(name) between 1 and 12),
  used int not null default 0 check (used >= 0)
);

-- 현재 라운드에서 손든 순서. id 가 곧 손든 순서이며, 라운드를 열 때 비워집니다.
create table if not exists raises (
  id bigint generated always as identity primary key,
  team_id text not null unique references teams (id) on delete cascade,
  status text not null check (status in ('answering', 'queued', 'wrong', 'correct', 'skipped')),
  refunded boolean not null default false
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
alter table raises enable row level security;
alter table game_secret enable row level security;

drop policy if exists "game readable" on game;
create policy "game readable" on game for select to anon, authenticated using (true);
drop policy if exists "teams readable" on teams;
create policy "teams readable" on teams for select to anon, authenticated using (true);
drop policy if exists "raises readable" on raises;
create policy "raises readable" on raises for select to anon, authenticated using (true);
-- game_secret 에는 정책이 없으므로 anon 은 읽을 수도 쓸 수도 없습니다.

revoke all on game, teams, raises, game_secret from anon, authenticated;
grant select on game, teams, raises to anon, authenticated;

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

-- 답변 중인 팀이 없을 때 대기 1순위를 '답변 중'으로 올리고 횟수를 차감합니다.
-- 그 사이 총 횟수가 줄어 횟수가 없어진 팀은 건너뜁니다(skipped).
-- 호출하는 쪽이 game 행을 잠근 상태여야 합니다.
create or replace function _promote_next() returns void
language plpgsql security definer set search_path = public as $$
declare
  g game%rowtype;
  e record;
begin
  select * into g from game where id = 1;
  for e in
    select r.id, r.team_id, t.used
      from raises r join teams t on t.id = r.team_id
     where r.status = 'queued'
     order by r.id
  loop
    if g.max_raises - e.used > 0 then
      update raises set status = 'answering' where id = e.id;
      update teams set used = used + 1 where id = e.team_id;
      return;
    end if;
    update raises set status = 'skipped' where id = e.id;
  end loop;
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

-- 거수. game 행을 잠그고 처리하므로 동시에 들어와도 손든 순서가 하나로 정해집니다.
-- 답변 중인 팀이 없으면 바로 답변 중이 되고 차감되며, 있으면 대기합니다.
create or replace function raise_hand(p_team_id text, p_round_id int) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  g game%rowtype;
  t teams%rowtype;
  v_answering boolean;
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
  if exists (select 1 from raises where team_id = p_team_id) then
    return jsonb_build_object('ok', false, 'reason', 'already-raised');
  end if;
  if g.max_raises - t.used <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'no-remaining');
  end if;

  v_answering := not exists (select 1 from raises where status = 'answering');
  insert into raises (team_id, status)
  values (p_team_id, case when v_answering then 'answering' else 'queued' end);
  if v_answering then
    update teams set used = used + 1 where id = p_team_id;
  end if;
  return jsonb_build_object('ok', true, 'answering', v_answering);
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
  perform 1 from game where id = 1 for update;
  delete from raises where true;
  update game set round_id = round_id + 1, round_status = 'open' where id = 1;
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

-- 화면 갱신용: 게임·팀·줄을 한 번에 읽습니다. (요청 수를 줄이기 위해 세 번 읽던 것을 하나로)
create or replace function get_state() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'game', (select jsonb_build_object('max_raises', max_raises, 'round_id', round_id, 'round_status', round_status)
               from game where id = 1),
    'teams', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'used', used)) from teams), '[]'::jsonb),
    'raises', coalesce((select jsonb_agg(jsonb_build_object('team_id', team_id, 'status', status, 'refunded', refunded)
                                         order by id) from raises), '[]'::jsonb)
  )
$$;

-- 한 팀의 남은 횟수를 p_delta 만큼 조정. 남은 횟수는 0 이상 max_raises 이하로 제한됩니다.
create or replace function admin_adjust_team(p_pin text, p_team_id text, p_delta int) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v text;
  g game%rowtype;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  select * into g from game where id = 1 for update;
  update teams t
     set used = g.max_raises - least(g.max_raises, greatest(0, greatest(0, g.max_raises - t.used) + coalesce(p_delta, 0)))
   where t.id = p_team_id
     and greatest(0, g.max_raises - t.used)
         <> least(g.max_raises, greatest(0, greatest(0, g.max_raises - t.used) + coalesce(p_delta, 0)));
  return jsonb_build_object('ok', true);
end $$;

-- 이번 문제 다시 시작: 차감된 횟수(복구하지 않은 것)를 모두 되돌리고 줄을 지운 뒤 다시 엽니다. 문제 번호는 유지.
create or replace function admin_restart_round(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v text;
  g game%rowtype;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  select * into g from game where id = 1 for update;
  if g.round_id = 0 then return jsonb_build_object('ok', true); end if;
  update teams t set used = greatest(0, t.used - 1)
   where exists (
     select 1 from raises r
      where r.team_id = t.id and not r.refunded
        and r.status in ('answering', 'wrong', 'correct')
   );
  delete from raises where true;
  update game set round_status = 'open' where id = 1;
  return jsonb_build_object('ok', true);
end $$;

-- 오답: 답변 중인 팀을 오답 처리하고 다음 순서의 팀을 올립니다. (이미 차감된 횟수는 그대로)
create or replace function admin_mark_wrong(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v text;
  g game%rowtype;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  select * into g from game where id = 1 for update;
  if g.round_status = 'open' and exists (select 1 from raises where status = 'answering') then
    update raises set status = 'wrong' where status = 'answering';
    perform _promote_next();
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- 정답: 답변 중인 팀을 정답 처리하고 라운드를 마칩니다. 대기 중이던 팀은 차감되지 않습니다.
create or replace function admin_mark_correct(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v text;
  g game%rowtype;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  select * into g from game where id = 1 for update;
  if g.round_status = 'open' and exists (select 1 from raises where status = 'answering') then
    update raises set status = 'correct' where status = 'answering';
    update game set round_status = 'closed' where id = 1;
  end if;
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

-- 이번 라운드에서 차감된 팀(답변 중·오답·정답)의 횟수를 1회 복구합니다. 건당 한 번만.
create or replace function admin_refund_team(p_pin text, p_team_id text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v text;
  n int;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  perform 1 from game where id = 1 for update;
  update teams set used = used - 1
   where id = p_team_id and used > 0
     and exists (
       select 1 from raises r
        where r.team_id = p_team_id and not r.refunded
          and r.status in ('answering', 'wrong', 'correct')
     );
  get diagnostics n = row_count;
  if n > 0 then
    update raises set refunded = true where team_id = p_team_id;
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function admin_remove_team(p_pin text, p_team_id text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v text;
  g game%rowtype;
  v_was_answering boolean;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  select * into g from game where id = 1 for update;
  v_was_answering := exists (select 1 from raises where team_id = p_team_id and status = 'answering');
  delete from teams where id = p_team_id; -- raises 도 함께 지워집니다
  if v_was_answering and g.round_status = 'open' then
    perform _promote_next();
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- 팀은 남기고 사용 횟수와 라운드만 처음으로.
create or replace function admin_reset_usage(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v text;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  delete from raises where true;
  update teams set used = 0 where true;
  update game set round_id = 0, round_status = 'closed' where id = 1;
  return jsonb_build_object('ok', true);
end $$;

-- 팀 목록까지 모두 지우고 처음부터. (팀당 횟수 설정은 유지)
create or replace function admin_reset_all(p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v text;
begin
  v := _check_pin(p_pin);
  if v is not null then return jsonb_build_object('ok', false, 'reason', v); end if;
  delete from raises where true;
  delete from teams where true;
  update game set round_id = 0, round_status = 'closed' where id = 1;
  return jsonb_build_object('ok', true);
end $$;

-- ───────────── 함수 실행 권한 ─────────────
-- 기본값은 모두에게 열려 있으므로 먼저 닫고, 필요한 함수만 엽니다.

drop function if exists admin_refund_winner(text); -- 이전 버전의 함수

revoke execute on function
  _check_pin(text), _promote_next(), get_state(), join_team(text), raise_hand(text, int),
  admin_verify(text), admin_open_round(text), admin_close_round(text), admin_restart_round(text),
  admin_mark_wrong(text), admin_mark_correct(text),
  admin_set_max_raises(text, int), admin_refund_team(text, text), admin_adjust_team(text, text, int), admin_remove_team(text, text),
  admin_reset_usage(text), admin_reset_all(text)
from public, anon, authenticated;

grant execute on function
  get_state(), join_team(text), raise_hand(text, int),
  admin_verify(text), admin_open_round(text), admin_close_round(text), admin_restart_round(text),
  admin_mark_wrong(text), admin_mark_correct(text),
  admin_set_max_raises(text, int), admin_refund_team(text, text), admin_adjust_team(text, text, int), admin_remove_team(text, text),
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

do $$
begin
  alter publication supabase_realtime add table raises;
exception when duplicate_object then null;
end $$;
