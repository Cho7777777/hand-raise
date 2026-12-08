import { describe, expect, it } from 'vitest'
import {
  closeRound,
  createInitialState,
  joinTeam,
  normalizeGame,
  openRound,
  raise,
  refundWinner,
  remainingOf,
  removeTeam,
  resetUsage,
  setMaxRaises,
  teamIdOf,
  type GameState,
} from './game'

function setup(maxRaises = 2, names = ['A팀', 'B팀']): { state: GameState; ids: string[] } {
  let state = createInitialState(maxRaises)
  const ids: string[] = []
  for (const name of names) {
    const joined = joinTeam(state, name)
    state = joined.state
    ids.push(joined.teamId!)
  }
  return { state, ids }
}

describe('팀 참가', () => {
  it('같은 이름(대소문자·공백 차이)은 같은 팀으로 합쳐진다', () => {
    const { state } = setup(2, ['Alpha  Team'])
    const again = joinTeam(state, ' alpha team ')
    expect(again.teamId).toBe(teamIdOf('Alpha Team'))
    expect(Object.keys(again.state.teams)).toHaveLength(1)
  })

  it('빈 이름은 거부하고 DB 키에 쓸 수 없는 문자는 치환한다', () => {
    const { state } = setup()
    expect(joinTeam(state, '   ').teamId).toBeNull()
    expect(teamIdOf('a.b/c#d')).toBe('a_b_c_d')
  })
})

describe('거수', () => {
  it('열린 라운드의 첫 거수만 성공하고 라운드가 닫히며 1회 차감된다', () => {
    const { state: s0, ids } = setup()
    const s1 = openRound(s0)
    const first = raise(s1, ids[0], s1.round.id)
    expect(first.result).toEqual({ ok: true })
    expect(first.state.round).toMatchObject({ status: 'closed', winnerTeamId: ids[0] })
    expect(remainingOf(first.state, ids[0])).toBe(1)

    const second = raise(first.state, ids[1], s1.round.id)
    expect(second.result).toEqual({ ok: false, reason: 'closed' })
    expect(remainingOf(second.state, ids[1])).toBe(2)
  })

  it('닫힌 라운드·지난 라운드·없는 팀·횟수 소진은 실패한다', () => {
    const { state: s0, ids } = setup(1)
    expect(raise(s0, ids[0], 0).result).toEqual({ ok: false, reason: 'closed' })

    const s1 = openRound(s0)
    expect(raise(s1, ids[0], 99).result).toEqual({ ok: false, reason: 'stale-round' })
    expect(raise(s1, 'nobody', s1.round.id).result).toEqual({ ok: false, reason: 'no-team' })

    const won = raise(s1, ids[0], s1.round.id).state
    const s2 = openRound(won)
    expect(raise(s2, ids[0], s2.round.id).result).toEqual({ ok: false, reason: 'no-remaining' })
    expect(raise(s2, ids[1], s2.round.id).result).toEqual({ ok: true })
  })

  it('입력 상태를 변경하지 않는다', () => {
    const { state: s0, ids } = setup()
    const s1 = openRound(s0)
    const snapshot = JSON.stringify(s1)
    raise(s1, ids[0], s1.round.id)
    expect(JSON.stringify(s1)).toBe(snapshot)
  })
})

describe('횟수 조정', () => {
  it('총 횟수를 바꿔도 이미 쓴 횟수는 유지되고 남은 횟수만 다시 계산된다', () => {
    const { state: s0, ids } = setup(5)
    let s = openRound(s0)
    s = raise(s, ids[0], s.round.id).state
    s = openRound(s)
    s = raise(s, ids[0], s.round.id).state
    s = openRound(s)
    s = raise(s, ids[0], s.round.id).state // used = 3
    expect(remainingOf(s, ids[0])).toBe(2)

    expect(remainingOf(setMaxRaises(s, 3), ids[0])).toBe(0)
    expect(remainingOf(setMaxRaises(s, 2), ids[0])).toBe(0) // 음수가 되지 않는다
    expect(remainingOf(setMaxRaises(s, 10), ids[0])).toBe(7)
    expect(setMaxRaises(s, 3).teams[ids[0]].used).toBe(3)
  })

  it('총 횟수는 0~99 정수로 보정된다', () => {
    const s = createInitialState()
    expect(setMaxRaises(s, -4).maxRaises).toBe(0)
    expect(setMaxRaises(s, 1000).maxRaises).toBe(99)
    expect(setMaxRaises(s, 2.6).maxRaises).toBe(3)
    expect(setMaxRaises(s, Number.NaN).maxRaises).toBe(3)
  })

  it('우승 팀 횟수 복구는 라운드당 한 번만 된다', () => {
    const { state: s0, ids } = setup()
    let s = openRound(s0)
    s = raise(s, ids[0], s.round.id).state
    s = refundWinner(s)
    expect(remainingOf(s, ids[0])).toBe(2)
    expect(refundWinner(s)).toBe(s)
  })
})

describe('관리', () => {
  it('열린 라운드를 닫을 수 있다', () => {
    const s = closeRound(openRound(setup().state))
    expect(s.round.status).toBe('closed')
  })

  it('우승 팀을 삭제하면 우승 기록도 비워진다', () => {
    const { state: s0, ids } = setup()
    let s = openRound(s0)
    s = raise(s, ids[0], s.round.id).state
    s = removeTeam(s, ids[0])
    expect(s.teams[ids[0]]).toBeUndefined()
    expect(s.round.winnerTeamId).toBeNull()
  })

  it('횟수 초기화는 팀을 남기고 사용량과 라운드만 되돌린다', () => {
    const { state: s0, ids } = setup()
    let s = openRound(s0)
    s = raise(s, ids[0], s.round.id).state
    s = resetUsage(s)
    expect(Object.keys(s.teams)).toHaveLength(2)
    expect(remainingOf(s, ids[0])).toBe(2)
    expect(s.round.id).toBe(0)
  })
})

describe('DB 값 보정', () => {
  it('값이 없으면 null, 필드가 비어 있어도 기본값으로 채운다', () => {
    expect(normalizeGame(null)).toBeNull()
    const n = normalizeGame({ maxRaises: 4, round: { id: 2, status: 'open' } })!
    expect(n.teams).toEqual({})
    expect(n.round).toEqual({ id: 2, status: 'open', winnerTeamId: null, refunded: false })
    expect(n.maxRaises).toBe(4)
  })
})
