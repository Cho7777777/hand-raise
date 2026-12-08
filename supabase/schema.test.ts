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
  // Supabase 의 기본 권한처럼 새 객체가 anon 에게 열려 있어도 스키마가 다시 닫는지 확인하기 위함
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
    winner_team_id: string | null
    max_raises: number
  }
const team = async (id: string) =>
  (await db.query<{ used: number }>(`select used from teams where id = $1`, [id])).rows[0]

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
    expect(await rpc(db, `admin_open_round('4321')`)).toEqual({ ok: true })
    expect(await state()).toMatchObject({ round_id: 1, round_status: 'open' })
  })

  it('모든 관리자 함수가 PIN 없이는 아무것도 바꾸지 못한다', async () => {
    await rpc(db, `join_team('A')`)
    const calls = [
      `admin_close_round('x')`,
      `admin_set_max_raises('x', 50)`,
      `admin_refund_winner('x')`,
      `admin_remove_team('x', 'a')`,
      `admin_reset_usage('x')`,
      `admin_reset_all('x')`,
    ]
    for (const c of calls) expect(await rpc(db, c)).toMatchObject({ ok: false })
    expect((await state()).max_raises).toBe(3)
    expect((await db.query(`select 1 from teams`)).rows).toHaveLength(1)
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
    await expect(db.query(`delete from teams`)).rejects.toThrow()
    await expect(db.query(`select _check_pin('4321')`)).rejects.toThrow()
    expect((await db.query(`select * from game`)).rows).toHaveLength(1)
    await db.exec('reset role')
  })
})

describe('거수', () => {
  it('열린 라운드의 첫 거수만 성공하고 라운드가 닫히며 1회 차감된다', async () => {
    await rpc(db, `join_team('A')`)
    await rpc(db, `join_team('B')`)
    await rpc(db, `admin_open_round('4321')`)

    expect(await rpc(db, `raise_hand('a', 1)`)).toEqual({ ok: true })
    expect(await state()).toMatchObject({ round_status: 'closed', winner_team_id: 'a' })
    expect((await team('a')).used).toBe(1)

    expect(await rpc(db, `raise_hand('b', 1)`)).toEqual({ ok: false, reason: 'closed' })
    expect((await team('b')).used).toBe(0)
  })

  it('라운드가 열리기 전·없는 팀·지난 라운드·횟수 소진은 실패한다', async () => {
    await rpc(db, `join_team('A')`)
    expect(await rpc(db, `raise_hand('a', 0)`)).toEqual({ ok: false, reason: 'closed' })
    await rpc(db, `admin_open_round('4321')`)
    expect(await rpc(db, `raise_hand('nobody', 1)`)).toEqual({ ok: false, reason: 'no-team' })
    expect(await rpc(db, `raise_hand('a', 9)`)).toEqual({ ok: false, reason: 'stale-round' })

    await rpc(db, `admin_set_max_raises('4321', 1)`)
    expect(await rpc(db, `raise_hand('a', 1)`)).toEqual({ ok: true })
    await rpc(db, `admin_open_round('4321')`)
    expect(await rpc(db, `raise_hand('a', 2)`)).toEqual({ ok: false, reason: 'no-remaining' })
  })

  it('동시에 들어온 거수도 승자는 한 팀뿐이다', async () => {
    for (const n of ['A', 'B', 'C', 'D', 'E']) await rpc(db, `join_team('${n}')`)
    await rpc(db, `admin_open_round('4321')`)
    const results = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map((id) => rpc(db, `raise_hand('${id}', 1)`)),
    )
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    const used = (await db.query<{ n: number }>(`select sum(used)::int as n from teams`)).rows[0].n
    expect(used).toBe(1)
  })
})

describe('횟수 조정·관리', () => {
  it('총 횟수를 바꿔도 사용한 횟수는 유지되고 0~99 로 보정된다', async () => {
    await rpc(db, `join_team('A')`)
    await rpc(db, `admin_set_max_raises('4321', 5)`)
    for (let i = 1; i <= 3; i++) {
      await rpc(db, `admin_open_round('4321')`)
      await rpc(db, `raise_hand('a', ${i})`)
    }
    expect((await team('a')).used).toBe(3)
    await rpc(db, `admin_set_max_raises('4321', 2)`) // 남은 횟수는 0 이 되지만 used 는 그대로
    expect((await team('a')).used).toBe(3)
    expect((await state()).max_raises).toBe(2)
    await rpc(db, `admin_set_max_raises('4321', 1000)`)
    expect((await state()).max_raises).toBe(99)
    await rpc(db, `admin_set_max_raises('4321', -5)`)
    expect((await state()).max_raises).toBe(0)
  })

  it('우승 팀 횟수 복구는 라운드당 한 번만 된다', async () => {
    await rpc(db, `join_team('A')`)
    await rpc(db, `admin_open_round('4321')`)
    await rpc(db, `raise_hand('a', 1)`)
    await rpc(db, `admin_refund_winner('4321')`)
    expect((await team('a')).used).toBe(0)
    await rpc(db, `admin_refund_winner('4321')`)
    expect((await team('a')).used).toBe(0)
  })

  it('마감·팀 삭제·초기화가 동작한다', async () => {
    await rpc(db, `join_team('A')`)
    await rpc(db, `join_team('B')`)
    await rpc(db, `admin_open_round('4321')`)
    await rpc(db, `admin_close_round('4321')`)
    expect((await state()).round_status).toBe('closed')

    await rpc(db, `admin_open_round('4321')`)
    await rpc(db, `raise_hand('a', 2)`)
    await rpc(db, `admin_remove_team('4321', 'a')`)
    expect((await state()).winner_team_id).toBeNull()
    expect((await db.query(`select 1 from teams`)).rows).toHaveLength(1)

    await rpc(db, `admin_open_round('4321')`)
    await rpc(db, `raise_hand('b', 3)`)
    await rpc(db, `admin_reset_usage('4321')`)
    expect((await team('b')).used).toBe(0)
    expect((await state()).round_id).toBe(0)

    await rpc(db, `admin_reset_all('4321')`)
    expect((await db.query(`select 1 from teams`)).rows).toHaveLength(0)
  })
})
