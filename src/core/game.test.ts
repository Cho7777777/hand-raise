import { describe, expect, it } from 'vitest'
import {
  COUNTDOWN_MS,
  finalizeTaps,
  roundTiming,
  submitTaps,
  TAP_GRACE_MS,
  type TapLedger,
  answeringEntry,
  closeRound,
  createInitialState,
  joinTeam,
  markCorrect,
  markWrong,
  normalizeGame,
  openRound as openRoundAt,
  queuePosition,
  raise as raiseAt,
  refundTeam,
  adjustTeam,
  restartRound as restartRoundAt,
  remainingOf,
  removeTeam,
  resetUsage,
  setMaxRaises,
  teamIdOf,
  type GameState,
} from './game'

/** 테스트 기준 시각. 문제는 T0 에 열리고 카운트다운이 끝난 START 부터 손들 수 있습니다. */
const T0 = 1_000_000
const START = T0 + COUNTDOWN_MS
const openRound = (state: GameState) => openRoundAt(state, { mode: 'raise', tapSeconds: 5 }, T0)
const raise = (state: GameState, teamId: string, roundId: number) => raiseAt(state, teamId, roundId, START)
const restartRound = (state: GameState) => restartRoundAt(state, T0)

function setup(maxRaises = 2, names = ['A팀', 'B팀', 'C팀']): { state: GameState; ids: string[] } {
  let state = createInitialState(maxRaises)
  const ids: string[] = []
  for (const name of names) {
    const joined = joinTeam(state, name)
    state = joined.state
    ids.push(joined.teamId!)
  }
  return { state, ids }
}

/** 라운드를 열고 주어진 순서대로 손든 상태를 만듭니다. */
function raised(state: GameState, ids: string[]): GameState {
  let s = openRound(state)
  for (const id of ids) s = raise(s, id, s.round.id).state
  return s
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

describe('거수와 순서', () => {
  it('첫 팀은 답변 중이 되어 1회 차감되고, 이후 팀은 손든 순서대로 대기한다', () => {
    const { state: s0, ids } = setup()
    const s = raised(s0, [ids[1], ids[0], ids[2]])
    expect(answeringEntry(s)?.teamId).toBe(ids[1])
    expect(s.round.status).toBe('open') // 첫 거수 뒤에도 라운드는 열려 있어 줄이 만들어진다
    expect(remainingOf(s, ids[1])).toBe(1)
    expect(remainingOf(s, ids[0])).toBe(2) // 대기 중인 팀은 아직 차감되지 않는다
    expect(queuePosition(s, ids[0])).toBe(1)
    expect(queuePosition(s, ids[2])).toBe(2)
    expect(queuePosition(s, ids[1])).toBeNull()
  })

  it('라운드당 팀별 한 번만 손들 수 있다', () => {
    const { state: s0, ids } = setup()
    const s = raised(s0, [ids[0]])
    expect(raise(s, ids[0], s.round.id).result).toEqual({ ok: false, reason: 'already-raised' })
  })

  it('닫힌 라운드·지난 라운드·없는 팀·횟수 소진은 실패한다', () => {
    const { state: s0, ids } = setup(1)
    expect(raise(s0, ids[0], 0).result).toEqual({ ok: false, reason: 'closed' })

    const s1 = openRound(s0)
    expect(raise(s1, ids[0], 99).result).toEqual({ ok: false, reason: 'stale-round' })
    expect(raise(s1, 'nobody', s1.round.id).result).toEqual({ ok: false, reason: 'no-team' })

    const answered = markCorrect(raised(s0, [ids[0]]))
    const s2 = openRound(answered)
    expect(raise(s2, ids[0], s2.round.id).result).toEqual({ ok: false, reason: 'no-remaining' })
    expect(raise(s2, ids[1], s2.round.id).result).toEqual({ ok: true, answering: true })
  })

  it('입력 상태를 변경하지 않는다', () => {
    const { state: s0, ids } = setup()
    const s1 = raised(s0, [ids[0]])
    const snapshot = JSON.stringify(s1)
    raise(s1, ids[1], s1.round.id)
    markWrong(s1)
    expect(JSON.stringify(s1)).toBe(snapshot)
  })
})

describe('오답·정답', () => {
  it('오답이면 다음 순서 팀이 답변 중이 되고 그때 차감된다', () => {
    const { state: s0, ids } = setup()
    let s = raised(s0, [ids[0], ids[1], ids[2]])
    s = markWrong(s)
    expect(s.entries.map((e) => e.status)).toEqual(['wrong', 'answering', 'queued'])
    expect(remainingOf(s, ids[0])).toBe(1) // 오답이어도 차감은 유지
    expect(remainingOf(s, ids[1])).toBe(1)
    expect(remainingOf(s, ids[2])).toBe(2)
    expect(queuePosition(s, ids[2])).toBe(1)
  })

  it('마지막 팀까지 오답이면 답변 중인 팀이 없어지고, 라운드가 열려 있으면 새로 손들 수 있다', () => {
    const { state: s0, ids } = setup()
    let s = raised(s0, [ids[0]])
    s = markWrong(s)
    expect(answeringEntry(s)).toBeNull()
    expect(s.round.status).toBe('open')
    const next = raise(s, ids[1], s.round.id)
    expect(next.result).toEqual({ ok: true, answering: true })
    // 이미 오답 처리된 팀은 같은 라운드에서 다시 손들 수 없다
    expect(raise(s, ids[0], s.round.id).result).toEqual({ ok: false, reason: 'already-raised' })
  })

  it('정답이면 라운드가 끝나고 대기 중이던 팀은 차감되지 않는다', () => {
    const { state: s0, ids } = setup()
    const s = markCorrect(raised(s0, [ids[0], ids[1]]))
    expect(s.round.status).toBe('closed')
    expect(s.entries.map((e) => e.status)).toEqual(['correct', 'queued'])
    expect(remainingOf(s, ids[1])).toBe(2)
  })

  it('대기 중 총 횟수가 줄어 횟수가 없어진 팀은 건너뛰고 다음 팀을 올린다', () => {
    const { state: s0, ids } = setup(1)
    let s = raised(s0, [ids[0], ids[1], ids[2]])
    // B 는 아직 대기 중(차감 전). 총 횟수를 0 으로 줄이면 아무도 더 답변할 수 없다.
    s = setMaxRaises(s, 0)
    s = markWrong(s)
    expect(s.entries.map((e) => e.status)).toEqual(['wrong', 'skipped', 'skipped'])
    expect(answeringEntry(s)).toBeNull()
  })

  it('답변 중인 팀이 없으면 오답·정답은 아무 일도 하지 않는다', () => {
    const { state: s0 } = setup()
    const s = openRound(s0)
    expect(markWrong(s)).toBe(s)
    expect(markCorrect(s)).toBe(s)
  })
})

describe('횟수 조정', () => {
  it('총 횟수를 바꿔도 이미 쓴 횟수는 유지되고 남은 횟수만 다시 계산된다', () => {
    const { state: s0, ids } = setup(5)
    let s = s0
    for (let i = 0; i < 3; i++) s = markCorrect(raised(s, [ids[0]]))
    expect(s.teams[ids[0]].used).toBe(3)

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

  it('차감된 팀의 횟수 복구는 팀·라운드당 한 번만 되고 대기 중인 팀에는 적용되지 않는다', () => {
    const { state: s0, ids } = setup()
    let s = raised(s0, [ids[0], ids[1]])
    expect(refundTeam(s, ids[1])).toBe(s) // 대기 중(차감 없음)
    s = refundTeam(s, ids[0])
    expect(remainingOf(s, ids[0])).toBe(2)
    expect(refundTeam(s, ids[0])).toBe(s)
  })
})

describe('팀별 횟수 조정', () => {
  it('남은 횟수를 0 이상 총 횟수 이하로 조정하고 변화가 없으면 같은 상태를 돌려준다', () => {
    const { state: s0, ids } = setup() // 총 2회
    expect(adjustTeam(s0, ids[0], 1)).toBe(s0) // 이미 최대
    let s = adjustTeam(s0, ids[0], -1)
    expect(remainingOf(s, ids[0])).toBe(1)
    expect(remainingOf(s, ids[1])).toBe(2) // 다른 팀은 그대로
    s = adjustTeam(s, ids[0], -5)
    expect(remainingOf(s, ids[0])).toBe(0)
    expect(adjustTeam(s, ids[0], -1)).toBe(s)
    s = adjustTeam(s, ids[0], 9)
    expect(remainingOf(s, ids[0])).toBe(2)
    expect(adjustTeam(s0, 'none', 1)).toBe(s0)
  })

  it('총 횟수를 줄여 남은 횟수가 0 이던 팀도 늘리면 정상 계산된다', () => {
    const { state: s0, ids } = setup() // 총 2회
    let s = raised(s0, [ids[0]])
    s = markWrong(s)
    s = openRound(s)
    s = raised(s, [ids[0]]) // ids[0] 2회 사용
    s = setMaxRaises(s, 1) // used 2 > max 1
    expect(remainingOf(s, ids[0])).toBe(0)
    s = adjustTeam(s, ids[0], 1)
    expect(remainingOf(s, ids[0])).toBe(1)
  })
})

describe('다시 시작', () => {
  it('차감된 횟수를 되돌리고 줄을 비운 채 같은 문제를 다시 연다', () => {
    const { state: s0, ids } = setup()
    let s = raised(s0, [ids[0], ids[1]])
    s = markWrong(s) // ids[0] 오답, ids[1] 답변 중
    s = refundTeam(s, ids[0]) // 이미 복구한 건 두 번 되돌리지 않는다
    const r = restartRound(s)
    expect(r.entries).toEqual([])
    expect(r.round).toMatchObject({ id: s.round.id, status: 'open' })
    expect(remainingOf(r, ids[0])).toBe(2)
    expect(remainingOf(r, ids[1])).toBe(2)
  })

  it('정답으로 끝난 문제도 다시 열리고, 시작 전에는 변화가 없다', () => {
    const { state: s0, ids } = setup()
    expect(restartRound(s0)).toBe(s0)
    const s = markCorrect(raised(s0, [ids[0]]))
    expect(restartRound(s).round.status).toBe('open')
    expect(remainingOf(restartRound(s), ids[0])).toBe(2)
  })
})

describe('관리', () => {
  it('열린 라운드를 닫을 수 있고 새 라운드를 열면 줄이 비워진다', () => {
    const { state: s0, ids } = setup()
    let s = closeRound(raised(s0, [ids[0]]))
    expect(s.round.status).toBe('closed')
    s = openRound(s)
    expect(s.entries).toEqual([])
    expect(s.round.id).toBe(2)
  })

  it('답변 중인 팀을 삭제하면 다음 순서 팀이 올라온다', () => {
    const { state: s0, ids } = setup()
    let s = raised(s0, [ids[0], ids[1]])
    s = removeTeam(s, ids[0])
    expect(s.teams[ids[0]]).toBeUndefined()
    expect(answeringEntry(s)?.teamId).toBe(ids[1])
    expect(remainingOf(s, ids[1])).toBe(1)
  })

  it('대기 중인 팀을 삭제하면 줄에서만 빠진다', () => {
    const { state: s0, ids } = setup()
    const s = removeTeam(raised(s0, [ids[0], ids[1], ids[2]]), ids[1])
    expect(queuePosition(s, ids[2])).toBe(1)
    expect(answeringEntry(s)?.teamId).toBe(ids[0])
  })

  it('횟수 초기화는 팀을 남기고 사용량·라운드·줄을 되돌린다', () => {
    const { state: s0, ids } = setup()
    const s = resetUsage(raised(s0, [ids[0], ids[1]]))
    expect(Object.keys(s.teams)).toHaveLength(3)
    expect(remainingOf(s, ids[0])).toBe(2)
    expect(s.round.id).toBe(0)
    expect(s.entries).toEqual([])
  })
})

describe('DB 값 보정', () => {
  it('값이 없으면 null, 필드가 비어 있어도 기본값으로 채운다', () => {
    expect(normalizeGame(null)).toBeNull()
    const n = normalizeGame({ maxRaises: 4, round: { id: 2, status: 'open' } })!
    expect(n.teams).toEqual({})
    expect(n.entries).toEqual([])
    expect(n.round).toMatchObject({ id: 2, status: 'open', mode: 'raise', startsAt: null, tapFinalized: false })
    expect(n.maxRaises).toBe(4)
  })

  it('알 수 없는 건 상태는 대기로 보정하고 잘못된 건은 버린다', () => {
    const n = normalizeGame({
      entries: [{ teamId: 'a', status: '???' }, { nope: 1 }, { teamId: 'b', status: 'wrong', refunded: true }],
    })!
    expect(n.entries).toEqual([
      { teamId: 'a', status: 'queued', refunded: false, taps: null },
      { teamId: 'b', status: 'wrong', refunded: true, taps: null },
    ])
  })
})

describe('카운트다운', () => {
  it('카운트다운 동안에는 손들 수 없고 끝나면 손들 수 있다', () => {
    const { state: s0, ids } = setup()
    const s = openRound(s0)
    expect(roundTiming(s.round, T0)).toBe('countdown')
    expect(raiseAt(s, ids[0], s.round.id, START - 1).result).toEqual({ ok: false, reason: 'not-started' })
    expect(roundTiming(s.round, START)).toBe('running')
    expect(raiseAt(s, ids[0], s.round.id, START).result).toMatchObject({ ok: true })
  })

  it('다시 시작하면 카운트다운부터 다시 진행된다', () => {
    const { state: s0, ids } = setup()
    const s = raised(s0, [ids[0]])
    const later = START + 60_000
    const r = restartRoundAt(s, later)
    expect(r.round.startsAt).toBe(later + COUNTDOWN_MS)
    expect(roundTiming(r.round, later + 1)).toBe('countdown')
  })
})

describe('터치 대결', () => {
  const openTap = (state: GameState, seconds = 5) => openRoundAt(state, { mode: 'tap', tapSeconds: seconds }, T0)
  const empty: TapLedger = { roundId: 0, devices: {} }
  const END = START + 5_000
  function tap(state: GameState, ledger: TapLedger, deviceId: string, teamId: string, count: number, at = END) {
    const r = submitTaps(state, ledger, { deviceId, teamId, roundId: state.round.id, count }, at)
    return r.ledger
  }

  it('팀 합계 순서로 줄을 정하고 1순위만 차감한다', () => {
    const { state: s0, ids } = setup()
    const s = openTap(s0)
    expect(raiseAt(s, ids[0], s.round.id, START).result).toEqual({ ok: false, reason: 'tap-mode' })
    let l = tap(s, empty, 'device-a1', ids[0], 20)
    l = tap(s, l, 'device-a2', ids[0], 10)
    l = tap(s, l, 'device-b1', ids[1], 45)
    l = tap(s, l, 'device-a1', ids[0], 5) // 누적값: 작아진 값은 무시
    expect(roundTiming(s.round, END)).toBe('tallying')
    expect(finalizeTaps(s, l, s.round.id, END)).toBe(s) // 여유 시간 전
    const f = finalizeTaps(s, l, s.round.id, END + TAP_GRACE_MS)
    expect(roundTiming(f.round, END + TAP_GRACE_MS)).toBe('decided')
    expect(f.entries.map((e) => [e.teamId, e.status, e.taps])).toEqual([
      [ids[1], 'answering', 45],
      [ids[0], 'queued', 30],
    ])
    expect(remainingOf(f, ids[1])).toBe(1)
    expect(remainingOf(f, ids[0])).toBe(2)
    expect(finalizeTaps(f, l, f.round.id, END + 9_999)).toBe(f) // 한 번만
  })

  it('1인당 초당 10회를 넘는 값은 잘리고 시간 밖의 값은 거절된다', () => {
    const { state: s0, ids } = setup()
    const s = openTap(s0)
    expect(submitTaps(s, empty, { deviceId: 'device-a1', teamId: ids[0], roundId: 1, count: 5 }, T0).failure).toBe(
      'out-of-time',
    )
    const l = tap(s, empty, 'device-a1', ids[0], 999, START + 1000) // 1초 경과 → 10 + 여유 10
    expect(l.devices['device-a1'].count).toBe(20)
    const l2 = tap(s, l, 'device-a1', ids[0], 999, END + 1000) // 끝난 뒤 여유 시간 안: 최대 50
    expect(l2.devices['device-a1'].count).toBe(50)
    expect(submitTaps(s, l2, { deviceId: 'device-a1', teamId: ids[0], roundId: 1, count: 60 }, END + TAP_GRACE_MS + 1).failure).toBe(
      'out-of-time',
    )
  })

  it('팀당 기기는 12대까지만 인정하고 0회 팀은 줄에 넣지 않는다', () => {
    const { state: s0, ids } = setup()
    const s = openTap(s0)
    let l = empty
    for (let i = 0; i < 12; i++) l = tap(s, l, `device-${i}0000`, ids[0], 1)
    expect(submitTaps(s, l, { deviceId: 'device-new00', teamId: ids[0], roundId: 1, count: 1 }, END).failure).toBe('team-full')
    const f = finalizeTaps(s, l, s.round.id, END + TAP_GRACE_MS)
    expect(f.entries.map((e) => e.teamId)).toEqual([ids[0]])
  })

  it('합계가 같으면 먼저 그 합계에 도달한 팀이 앞선다', () => {
    const { state: s0, ids } = setup()
    const s = openTap(s0)
    let l = tap(s, empty, 'device-b1', ids[1], 10, END - 2000)
    l = tap(s, l, 'device-a1', ids[0], 10, END - 1000)
    const f = finalizeTaps(s, l, s.round.id, END + TAP_GRACE_MS)
    expect(f.entries.map((e) => e.teamId)).toEqual([ids[1], ids[0]])
  })
})
