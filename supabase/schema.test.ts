import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')

/** Supabase 가 기본 제공하는 역할·publication 을 흉내 낸 뒤 스키마를 적용합니다. */
async function freshDb() {
  const db = new PGlite()
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    grant usage on schema public to anon, authenticated;
    create publication supabase_realtime;
  `)
  await db.exec(schema)
  return db
}

type Json = Record<string, unknown>
async function rpc(db: PGlite, sql: string, role = 'anon'): Promise<Json> {
  await db.exec(`set role ${role}`)
  try {
    const res = await db.query<{ r: Json }>(`select ${sql} as r`)
    return res.rows[0].r
  } finally {
    await db.exec('reset role')
  }
}

let db: PGlite
beforeEach(async () => {
  db = await freshDb()
  await db.exec(`update game_secret set pin = '4321'`)
})

const state = async () =>
  (await db.query<Json>(`select * from game`)).rows[0] as {
    round_id: number
    round_status: string
    max_raises: number
  }
const used = async (id: string) =>
  (await db.query<{ used: number }>(`select used from teams where id = $1`, [id])).rows[0].used
/** 현재 줄: 손든 순서대로 '팀:상태' */
const queue = async () =>
  (await db.query<{ q: string }>(`select team_id || ':' || status as q from raises order by id`)).rows.map(
    (r) => r.q,
  )

async function join(...names: string[]) {
  for (const n of names) await rpc(db, `join_team('${n}')`)
}
/** 카운트다운을 건너뛰어 바로 시작된 상태로 만듭니다. (터치 대결이면 지금부터 tap_seconds 동안) */
async function go() {
  await db.exec(`update game set starts_at = now() - interval '10 milliseconds',
    ends_at = case when mode = 'tap' then now() - interval '10 milliseconds' + make_interval(secs => tap_seconds) end`)
}
/** 터치 대결이 거의 끝나 가는 상태(1초 남음)로 만듭니다. 그동안 충분히 연타했다고 볼 수 있습니다. */
async function lateTaps() {
  await db.exec(`update game set starts_at = now() - make_interval(secs => tap_seconds - 1),
    ends_at = now() + interval '1 second'`)
}
/** 터치 대결 시간을 (여유 시간까지) 끝난 상태로 만듭니다. */
async function endTaps() {
  await db.exec(`update game set starts_at = now() - make_interval(secs => tap_seconds + 3),
    ends_at = now() - interval '4 seconds'`)
}
/** 문제를 열고 카운트다운을 건너뜁니다. */
async function open(mode = 'raise', seconds = 5) {
  const r = await rpc(db, `admin_open_round('4321', '${mode}', ${seconds})`)
  await go()
  return r
}

describe('팀 참가', () => {
  it('같은 이름(대소문자·공백 차이)은 같은 팀으로 합쳐진다', async () => {
    const a = await rpc(db, `join_team('Alpha  Team')`)
    const b = await rpc(db, `join_team(' alpha team ')`)
    expect(a).toEqual({ ok: true, team_id: 'alpha team' })
    expect(b).toEqual(a)
    expect((await db.query(`select 1 from teams`)).rows).toHaveLength(1)
  })

  it('빈 이름은 거부하고 팀 수는 60개로 제한된다', async () => {
    expect(await rpc(db, `join_team('   ')`)).toEqual({ ok: false, reason: 'empty-name' })
    for (let i = 0; i < 60; i++) await rpc(db, `join_team('팀${i}')`)
    expect(await rpc(db, `join_team('팀 61')`)).toEqual({ ok: false, reason: 'too-many-teams' })
    expect(await rpc(db, `join_team('팀0')`)).toMatchObject({ ok: true }) // 기존 팀은 계속 합류 가능
  })
})

describe('관리자 권한', () => {
  it('PIN 이 틀리면 라운드를 열 수 없다', async () => {
    expect(await rpc(db, `admin_open_round('0000')`)).toEqual({ ok: false, reason: 'bad-pin' })
    expect(await rpc(db, `admin_open_round(null)`)).toEqual({ ok: false, reason: 'bad-pin' })
    expect((await state()).round_status).toBe('closed')
    expect(await open()).toEqual({ ok: true })
    expect(await state()).toMatchObject({ round_id: 1, round_status: 'open' })
  })

  it('모든 관리자 함수가 PIN 없이는 아무것도 바꾸지 못한다', async () => {
    await join('A', 'B')
    await open()
    await rpc(db, `raise_hand('a', 1)`)
    await rpc(db, `raise_hand('b', 1)`)
    const before = await queue()
    const calls = [
      `admin_close_round('x')`,
      `admin_mark_wrong('x')`,
      `admin_mark_correct('x')`,
      `admin_set_max_raises('x', 50)`,
      `admin_refund_team('x', 'a')`,
      `admin_remove_team('x', 'a')`,
      `admin_reset_usage('x')`,
      `admin_reset_all('x')`,
    ]
    for (const c of calls) expect(await rpc(db, c)).toMatchObject({ ok: false })
    expect((await state()).max_raises).toBe(3)
    expect((await state()).round_status).toBe('open')
    expect(await queue()).toEqual(before)
    expect(await used('a')).toBe(1)
  })

  it('PIN 을 8번 틀리면 60초간 잠기고 그동안은 올바른 PIN 도 거부한다', async () => {
    for (let i = 0; i < 8; i++) await rpc(db, `admin_verify('nope')`)
    expect(await rpc(db, `admin_verify('4321')`)).toEqual({ ok: false, reason: 'locked' })
    await db.exec(`update game_secret set locked_until = now() - interval '1 second'`)
    expect(await rpc(db, `admin_verify('4321')`)).toEqual({ ok: true })
  })

  it('참가자는 테이블을 직접 읽기만 할 수 있고 PIN 은 볼 수 없다', async () => {
    await db.exec('set role anon')
    await expect(db.query(`select pin from game_secret`)).rejects.toThrow()
    await expect(db.query(`update game set round_status = 'open'`)).rejects.toThrow()
    await expect(db.query(`insert into teams (id, name) values ('x', 'x')`)).rejects.toThrow()
    await expect(db.query(`insert into raises (team_id, status) values ('x', 'answering')`)).rejects.toThrow()
    await expect(db.query(`update raises set status = 'correct'`)).rejects.toThrow()
    await expect(db.query(`delete from teams`)).rejects.toThrow()
    await expect(db.query(`select _check_pin('4321')`)).rejects.toThrow()
    await expect(db.query(`select _promote_next()`)).rejects.toThrow()
    expect((await db.query(`select * from game`)).rows).toHaveLength(1)
    expect((await db.query(`select * from raises`)).rows).toHaveLength(0)
    await db.exec('reset role')
  })
})

describe('거수와 순서', () => {
  it('첫 팀은 답변 중이 되어 차감되고, 이후 팀은 손든 순서대로 대기한다(차감 없음)', async () => {
    await join('A', 'B', 'C')
    await open()
    expect(await rpc(db, `raise_hand('b', 1)`)).toEqual({ ok: true, answering: true })
    expect(await rpc(db, `raise_hand('a', 1)`)).toEqual({ ok: true, answering: false })
    expect(await rpc(db, `raise_hand('c', 1)`)).toEqual({ ok: true, answering: false })
    expect(await queue()).toEqual(['b:answering', 'a:queued', 'c:queued'])
    expect((await state()).round_status).toBe('open')
    expect(await used('b')).toBe(1)
    expect(await used('a')).toBe(0)
  })

  it('라운드당 팀별 한 번만 손들 수 있다', async () => {
    await join('A')
    await open()
    await rpc(db, `raise_hand('a', 1)`)
    expect(await rpc(db, `raise_hand('a', 1)`)).toEqual({ ok: false, reason: 'already-raised' })
    expect(await used('a')).toBe(1)
  })

  it('라운드가 열리기 전·없는 팀·지난 라운드·횟수 소진은 실패한다', async () => {
    await join('A', 'B')
    expect(await rpc(db, `raise_hand('a', 0)`)).toEqual({ ok: false, reason: 'closed' })
    await open()
    expect(await rpc(db, `raise_hand('nobody', 1)`)).toEqual({ ok: false, reason: 'no-team' })
    expect(await rpc(db, `raise_hand('a', 9)`)).toEqual({ ok: false, reason: 'stale-round' })

    await rpc(db, `admin_set_max_raises('4321', 1)`)
    await rpc(db, `raise_hand('a', 1)`)
    await rpc(db, `admin_mark_correct('4321')`)
    await open()
    expect(await rpc(db, `raise_hand('a', 2)`)).toEqual({ ok: false, reason: 'no-remaining' })
    expect(await rpc(db, `raise_hand('b', 2)`)).toMatchObject({ ok: true })
  })

  it('동시에 들어온 거수도 답변 중인 팀은 하나뿐이고 모두 순서를 갖는다', async () => {
    await join('A', 'B', 'C', 'D', 'E')
    await open()
    const results = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map((id) => rpc(db, `raise_hand('${id}', 1)`)),
    )
    expect(results.filter((r) => r.answering === true)).toHaveLength(1)
    expect(results.filter((r) => r.ok)).toHaveLength(5)
    const rows = await queue()
    expect(rows.filter((r) => r.endsWith(':answering'))).toHaveLength(1)
    const total = (await db.query<{ n: number }>(`select sum(used)::int as n from teams`)).rows[0].n
    expect(total).toBe(1)
  })
})

describe('오답·정답', () => {
  it('오답이면 다음 순서 팀이 답변 중이 되고 그때 차감된다', async () => {
    await join('A', 'B', 'C')
    await open()
    for (const id of ['a', 'b', 'c']) await rpc(db, `raise_hand('${id}', 1)`)
    await rpc(db, `admin_mark_wrong('4321')`)
    expect(await queue()).toEqual(['a:wrong', 'b:answering', 'c:queued'])
    expect([await used('a'), await used('b'), await used('c')]).toEqual([1, 1, 0])
  })

  it('마지막 팀까지 오답이면 답변 팀이 없어지고, 열린 라운드에서 새로 손들 수 있다', async () => {
    await join('A', 'B')
    await open()
    await rpc(db, `raise_hand('a', 1)`)
    await rpc(db, `admin_mark_wrong('4321')`)
    expect(await queue()).toEqual(['a:wrong'])
    expect((await state()).round_status).toBe('open')
    expect(await rpc(db, `raise_hand('b', 1)`)).toEqual({ ok: true, answering: true })
    // 오답 처리된 팀은 같은 라운드에서 다시 손들 수 없다
    expect(await rpc(db, `raise_hand('a', 1)`)).toEqual({ ok: false, reason: 'already-raised' })
  })

  it('정답이면 라운드가 끝나고 대기 중이던 팀은 차감되지 않는다', async () => {
    await join('A', 'B')
    await open()
    await rpc(db, `raise_hand('a', 1)`)
    await rpc(db, `raise_hand('b', 1)`)
    await rpc(db, `admin_mark_correct('4321')`)
    expect(await queue()).toEqual(['a:correct', 'b:queued'])
    expect((await state()).round_status).toBe('closed')
    expect(await used('b')).toBe(0)
    expect(await rpc(db, `raise_hand('b', 1)`)).toEqual({ ok: false, reason: 'closed' })
  })

  it('대기 중 총 횟수가 줄어 횟수가 없어진 팀은 건너뛴다', async () => {
    await join('A', 'B', 'C')
    await rpc(db, `admin_set_max_raises('4321', 1)`)
    await open()
    for (const id of ['a', 'b', 'c']) await rpc(db, `raise_hand('${id}', 1)`)
    await rpc(db, `admin_set_max_raises('4321', 0)`)
    await rpc(db, `admin_mark_wrong('4321')`)
    expect(await queue()).toEqual(['a:wrong', 'b:skipped', 'c:skipped'])
  })

  it('답변 중인 팀이 없으면 오답·정답은 아무 일도 하지 않는다', async () => {
    await open()
    expect(await rpc(db, `admin_mark_wrong('4321')`)).toEqual({ ok: true })
    expect(await rpc(db, `admin_mark_correct('4321')`)).toEqual({ ok: true })
    expect((await state()).round_status).toBe('open')
  })

  it('라운드가 닫혀 있으면 오답 처리로 다음 팀이 올라오지 않는다', async () => {
    await join('A', 'B')
    await open()
    await rpc(db, `raise_hand('a', 1)`)
    await rpc(db, `raise_hand('b', 1)`)
    await rpc(db, `admin_close_round('4321')`)
    await rpc(db, `admin_mark_wrong('4321')`)
    expect(await queue()).toEqual(['a:answering', 'b:queued'])
  })
})

describe('횟수 조정·관리', () => {
  it('총 횟수를 바꿔도 사용한 횟수는 유지되고 0~99 로 보정된다', async () => {
    await join('A')
    await rpc(db, `admin_set_max_raises('4321', 5)`)
    for (let i = 1; i <= 3; i++) {
      await open()
      await rpc(db, `raise_hand('a', ${i})`)
      await rpc(db, `admin_mark_correct('4321')`)
    }
    expect(await used('a')).toBe(3)
    await rpc(db, `admin_set_max_raises('4321', 2)`) // 남은 횟수는 0 이 되지만 used 는 그대로
    expect(await used('a')).toBe(3)
    expect((await state()).max_raises).toBe(2)
    await rpc(db, `admin_set_max_raises('4321', 1000)`)
    expect((await state()).max_raises).toBe(99)
    await rpc(db, `admin_set_max_raises('4321', -5)`)
    expect((await state()).max_raises).toBe(0)
  })

  it('차감된 팀의 횟수 복구는 건당 한 번만 되고 대기 중인 팀에는 적용되지 않는다', async () => {
    await join('A', 'B')
    await open()
    await rpc(db, `raise_hand('a', 1)`)
    await rpc(db, `raise_hand('b', 1)`)
    await rpc(db, `admin_refund_team('4321', 'b')`) // 대기 중: 차감이 없으니 변화 없음
    expect(await used('b')).toBe(0)
    await rpc(db, `admin_refund_team('4321', 'a')`)
    expect(await used('a')).toBe(0)
    await rpc(db, `admin_refund_team('4321', 'a')`)
    expect(await used('a')).toBe(0)
  })

  it('get_state 는 게임·팀·줄을 한 번에 돌려주고 익명 사용자가 호출할 수 있다', async () => {
    await join('A', 'B')
    await open()
    await rpc(db, `raise_hand('b', 1)`)
    const s = (await rpc(db, `get_state()`)) as {
      game: { round_id: number; round_status: string; max_raises: number }
      teams: { id: string; used: number }[]
      raises: { team_id: string; status: string; refunded: boolean }[]
    }
    expect(s.game).toMatchObject({ round_id: 1, round_status: 'open' })
    expect(s.teams.map((t) => t.id).sort()).toEqual(['a', 'b'])
    expect(s.teams.find((t) => t.id === 'b')?.used).toBe(1)
    expect(s.raises).toEqual([{ team_id: 'b', status: 'answering', refunded: false, taps: null }])
    expect(JSON.stringify(s)).not.toContain('pin')
  })

  it('팀별 남은 횟수 조정은 PIN 이 필요하고 0 ~ 총 횟수 범위로 제한된다', async () => {
    await join('A', 'B')
    await rpc(db, `admin_set_max_raises('4321', 3)`)
    expect(await rpc(db, `admin_adjust_team('0000', 'a', -1)`)).toEqual({ ok: false, reason: 'bad-pin' })
    await rpc(db, `admin_adjust_team('4321', 'a', -1)`)
    expect(await used('a')).toBe(1)
    expect(await used('b')).toBe(0)
    await rpc(db, `admin_adjust_team('4321', 'a', -9)`)
    expect(await used('a')).toBe(3) // 남은 0
    await rpc(db, `admin_adjust_team('4321', 'a', 9)`)
    expect(await used('a')).toBe(0) // 총 횟수까지만
    await rpc(db, `admin_adjust_team('4321', 'a', null)`)
    expect(await used('a')).toBe(0)
    // 총 횟수를 줄여 used 가 max 를 넘은 팀: 늘리면 정상 계산
    await rpc(db, `admin_adjust_team('4321', 'a', -3)`)
    await rpc(db, `admin_set_max_raises('4321', 1)`)
    await rpc(db, `admin_adjust_team('4321', 'a', 1)`)
    expect(await used('a')).toBe(0)
  })

  it('다시 시작하면 차감된 횟수가 모두 되돌려지고 줄이 비워진 채 같은 문제가 다시 열린다', async () => {
    await join('A', 'B', 'C')
    await open()
    await rpc(db, `raise_hand('a', 1)`)
    await rpc(db, `raise_hand('b', 1)`)
    await rpc(db, `admin_mark_wrong('4321')`) // a 오답(차감 유지), b 답변 중(차감)
    await rpc(db, `admin_refund_team('4321', 'a')`) // 이미 복구한 건은 다시 되돌리지 않는다
    expect(await used('a')).toBe(0)
    expect(await used('b')).toBe(1)
    expect(await rpc(db, `admin_restart_round('0000')`)).toEqual({ ok: false, reason: 'bad-pin' })
    expect(await rpc(db, `admin_restart_round('4321')`)).toEqual({ ok: true })
    expect(await used('a')).toBe(0)
    expect(await used('b')).toBe(0)
    expect((await db.query(`select 1 from raises`)).rows).toHaveLength(0)
    expect(await state()).toMatchObject({ round_id: 1, round_status: 'open' })
    expect(await rpc(db, `raise_hand('c', 1)`)).toEqual({ ok: false, reason: 'not-started' }) // 다시 카운트다운
    await go()
    expect(await rpc(db, `raise_hand('c', 1)`)).toMatchObject({ ok: true, answering: true })
  })

  it('문제를 열면 카운트다운 동안에는 손들 수 없다', async () => {
    await join('A')
    expect(await rpc(db, `admin_open_round('4321', 'raise', 5)`)).toEqual({ ok: true })
    const g = (await db.query<{ wait: number; ends_at: string | null }>(
      `select extract(epoch from starts_at - now())::float8 as wait, ends_at from game`,
    )).rows[0]
    expect(g.wait).toBeGreaterThan(2)
    expect(g.ends_at).toBeNull()
    expect(await rpc(db, `raise_hand('a', 1)`)).toEqual({ ok: false, reason: 'not-started' })
    await go()
    expect(await rpc(db, `raise_hand('a', 1)`)).toMatchObject({ ok: true })
  })

  it('정답으로 끝난 문제도 다시 시작하면 열리고, 시작 전이면 아무 일도 없다', async () => {
    await join('A')
    expect(await rpc(db, `admin_restart_round('4321')`)).toEqual({ ok: true })
    expect((await state()).round_id).toBe(0)
    await open()
    await rpc(db, `raise_hand('a', 1)`)
    await rpc(db, `admin_mark_correct('4321')`)
    expect((await state()).round_status).toBe('closed')
    await rpc(db, `admin_restart_round('4321')`)
    expect(await state()).toMatchObject({ round_id: 1, round_status: 'open' })
    expect(await used('a')).toBe(0)
  })

  it('답변 중인 팀을 삭제하면 다음 순서 팀이 올라오고, 대기 팀을 삭제하면 줄에서만 빠진다', async () => {
    await join('A', 'B', 'C')
    await open()
    for (const id of ['a', 'b', 'c']) await rpc(db, `raise_hand('${id}', 1)`)
    await rpc(db, `admin_remove_team('4321', 'b')`)
    expect(await queue()).toEqual(['a:answering', 'c:queued'])
    await rpc(db, `admin_remove_team('4321', 'a')`)
    expect(await queue()).toEqual(['c:answering'])
    expect(await used('c')).toBe(1)
  })

  it('새 라운드를 열면 이전 줄이 비워진다', async () => {
    await join('A')
    await open()
    await rpc(db, `raise_hand('a', 1)`)
    await open()
    expect(await queue()).toEqual([])
    expect(await rpc(db, `raise_hand('a', 2)`)).toMatchObject({ ok: true })
  })

  it('횟수 초기화·전체 초기화가 동작한다', async () => {
    await join('A', 'B')
    await open()
    await rpc(db, `raise_hand('a', 1)`)
    await rpc(db, `admin_reset_usage('4321')`)
    expect(await used('a')).toBe(0)
    expect(await queue()).toEqual([])
    expect((await state()).round_id).toBe(0)

    await open()
    await rpc(db, `raise_hand('b', 1)`)
    await rpc(db, `admin_reset_all('4321')`)
    expect((await db.query(`select 1 from teams`)).rows).toHaveLength(0)
    expect(await queue()).toEqual([])
  })
})

describe('이전 버전에서 다시 실행(마이그레이션)', () => {
  it('이전 구조의 DB 에 새 스키마를 실행해도 PIN·팀이 유지되고 새 함수가 동작한다', async () => {
    const old = new PGlite()
    await old.exec(`
      create role anon nologin; create role authenticated nologin;
      grant usage on schema public to anon, authenticated;
      create publication supabase_realtime;
      create table game (id int primary key default 1 check (id = 1), max_raises int not null default 3,
        round_id int not null default 0, round_status text not null default 'closed',
        winner_team_id text, refunded boolean not null default false);
      insert into game (id) values (1);
      create table teams (id text primary key, name text not null, used int not null default 0);
      insert into teams values ('a', 'A', 2);
      create table game_secret (id int primary key default 1, pin text not null,
        fail_count int not null default 0, locked_until timestamptz);
      insert into game_secret (id, pin) values (1, 'my-pin');
      create function admin_refund_winner(p_pin text) returns jsonb language sql as $$ select '{}'::jsonb $$;
    `)
    await old.exec(schema)
    expect((await old.query(`select pin from game_secret`)).rows[0]).toEqual({ pin: 'my-pin' })
    expect((await old.query(`select used from teams`)).rows[0]).toEqual({ used: 2 })
    const cols = (
      await old.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_name = 'game'`,
      )
    ).rows.map((r) => r.column_name)
    expect(cols).not.toContain('winner_team_id')
    const fn = await old.query(`select 1 from pg_proc where proname = 'admin_refund_winner'`)
    expect(fn.rows).toHaveLength(0)
    const r = await old.query<{ r: Json }>(`select admin_open_round('my-pin') as r`)
    expect(r.rows[0].r).toEqual({ ok: true })
  })
})

describe('터치 대결', () => {
  const taps = (device: string, team: string, count: number, round = 1) =>
    rpc(db, `submit_taps('${device}', '${team}', ${round}, ${count})`)
  const finalize = (round = 1) => rpc(db, `finalize_taps(${round})`)
  const tapsOf = async () =>
    (await db.query<{ q: string }>(`select team_id || ':' || status || ':' || taps as q from raises order by id`)).rows.map(
      (r) => r.q,
    )

  it('팀 합계가 많은 순서로 줄이 정해지고 1순위만 차감된다', async () => {
    await join('A', 'B', 'C')
    await open('tap', 5)
    await lateTaps()
    expect(await taps('device-a1', 'a', 20)).toEqual({ ok: true })
    await taps('device-a2', 'a', 10)
    await taps('device-b1', 'b', 45)
    await taps('device-a1', 'a', 15) // 줄어든 값은 무시 (누적값이라 큰 값만 인정)
    expect(await rpc(db, `raise_hand('a', 1)`)).toEqual({ ok: false, reason: 'tap-mode' })
    expect(await finalize()).toEqual({ ok: false, reason: 'too-early' })
    await endTaps()
    expect(await finalize()).toEqual({ ok: true, done: true })
    expect(await finalize()).toEqual({ ok: true, done: true }) // 두 번째부터는 아무 일도 없음
    expect(await tapsOf()).toEqual(['b:answering:45', 'a:queued:30']) // C 는 0 회라 줄에 없음
    expect(await used('b')).toBe(1)
    expect(await used('a')).toBe(0)
    await rpc(db, `admin_mark_wrong('4321')`)
    expect(await tapsOf()).toEqual(['b:wrong:45', 'a:answering:30'])
  })

  it('1인당 초당 10회를 넘는 값은 잘리고, 시간 밖이나 다른 라운드의 값은 거절된다', async () => {
    await join('A')
    await rpc(db, `admin_open_round('4321', 'tap', 5)`)
    expect(await taps('device-a1', 'a', 5)).toEqual({ ok: false, reason: 'out-of-time' }) // 카운트다운 중
    await go()
    await taps('device-a1', 'a', 999) // 막 시작: 경과 0초 → 여유 10회까지만
    expect((await db.query<{ count: number }>(`select count from tap_counts`)).rows[0].count).toBeLessThanOrEqual(11)
    expect(await taps('device-a1', 'a', 5, 2)).toEqual({ ok: false, reason: 'closed' })
    expect(await taps('short', 'a', 5)).toEqual({ ok: false, reason: 'bad-request' })
    expect(await taps('device-x1', 'nope', 5)).toEqual({ ok: false, reason: 'bad-request' })
    await endTaps()
    await taps('device-a1', 'a', 999) // 끝난 뒤(여유 시간 밖)
    expect(await taps('device-a1', 'a', 999)).toEqual({ ok: false, reason: 'out-of-time' })
    // 총량은 tap_seconds * 10 을 넘지 못한다
    await db.exec(`update game set ends_at = now() + interval '1 second', starts_at = now() - interval '20 seconds'`)
    await taps('device-a1', 'a', 999)
    expect((await db.query<{ count: number }>(`select count from tap_counts`)).rows[0].count).toBe(50)
  })

  it('팀당 기기는 12대까지만 인정한다', async () => {
    await join('A')
    await open('tap', 5)
    for (let i = 0; i < 12; i++) expect(await taps(`device-${i}0000`, 'a', 1)).toEqual({ ok: true })
    expect(await taps('device-new00', 'a', 1)).toEqual({ ok: false, reason: 'team-full' })
    expect(await taps('device-00000', 'a', 3)).toEqual({ ok: true }) // 이미 등록된 기기는 계속 보낼 수 있음
  })

  it('합계가 같으면 먼저 그 합계에 도달한 팀이 앞선다', async () => {
    await join('A', 'B')
    await open('tap', 5)
    await taps('device-b1', 'b', 10)
    await db.exec(`update tap_counts set updated_at = now() - interval '1 second'`)
    await taps('device-a1', 'a', 10)
    await endTaps()
    await finalize()
    expect(await tapsOf()).toEqual(['b:answering:10', 'a:queued:10'])
  })

  it('다시 시작하면 터치 기록이 지워지고 카운트다운부터 다시 진행된다', async () => {
    await join('A')
    await open('tap', 5)
    await taps('device-a1', 'a', 10)
    await endTaps()
    await finalize()
    expect(await used('a')).toBe(1)
    await rpc(db, `admin_restart_round('4321')`)
    expect(await used('a')).toBe(0)
    expect((await db.query(`select 1 from tap_counts`)).rows).toHaveLength(0)
    expect((await db.query(`select 1 from raises`)).rows).toHaveLength(0)
    const g = (await db.query<{ wait: number; tap_finalized: boolean; len: number }>(
      `select extract(epoch from starts_at - now())::float8 as wait, tap_finalized,
              extract(epoch from ends_at - starts_at)::float8 as len from game`,
    )).rows[0]
    expect(g).toMatchObject({ tap_finalized: false, len: 5 })
    expect(g.wait).toBeGreaterThan(2)
  })

  it('get_state 에 모드·시간·서버 시각·팀 합계가 들어 있고, 기기별 기록은 읽을 수 없다', async () => {
    await join('A')
    await open('tap', 7)
    await taps('device-a1', 'a', 10)
    await endTaps()
    await finalize()
    const s = (await rpc(db, `get_state()`)) as any
    expect(s.game).toMatchObject({ mode: 'tap', tap_seconds: 7, tap_finalized: true })
    expect(typeof s.game.starts_at).toBe('number')
    expect(Math.abs(s.server_now - Date.now())).toBeLessThan(5000)
    expect(s.raises[0]).toMatchObject({ team_id: 'a', taps: 10 })
    await db.exec('set role anon')
    await expect(db.query('select * from tap_counts')).rejects.toThrow()
    await db.exec('reset role')
  })

  it('터치 시간은 3~30초로 제한된다', async () => {
    await rpc(db, `admin_open_round('4321', 'tap', 100)`)
    expect((await db.query<{ tap_seconds: number }>(`select tap_seconds from game`)).rows[0].tap_seconds).toBe(30)
    await rpc(db, `admin_open_round('4321', 'tap', 1)`)
    expect((await db.query<{ tap_seconds: number }>(`select tap_seconds from game`)).rows[0].tap_seconds).toBe(3)
  })
})
