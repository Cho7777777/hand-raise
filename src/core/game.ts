/**
 * 게임 상태와 규칙. 외부(서버·DOM)에 의존하지 않는 순수 함수만 둡니다.
 * 실제 서버 규칙은 supabase/schema.sql 에 있고, 이 파일은 타입과 로컬 데모 모드가 함께 씁니다.
 * 모든 함수는 새 상태를 반환하며 입력을 변경하지 않습니다.
 *
 * 한 라운드의 흐름
 *   - 라운드가 열려 있는 동안 팀은 한 번씩 손들 수 있고, 손든 순서대로 줄(entries)이 만들어집니다.
 *   - 가장 먼저 손든 팀이 "답변 중"이 되며 이때 횟수가 1 차감됩니다.
 *   - 관리자가 오답 처리하면 다음 순서의 팀이 답변 중이 되고(차감), 정답 처리하면 라운드가 끝납니다.
 *   - 문제를 열면 5초 카운트다운 뒤에 시작됩니다. 그 전에 누른 거수는 거절됩니다.
 *   - 터치 대결 모드: 정해진 시간 동안 팀원들이 연타하고, 팀 합계가 많은 순서로 줄이 정해집니다.
 *
 * 시각(now, startsAt, endsAt)은 모두 서버 기준 밀리초입니다.
 */

export type RoundStatus = 'closed' | 'open'
/** raise: 먼저 누른 순서 / tap: 정해진 시간 동안 팀 합계 터치 수 순서 */
export type RoundMode = 'raise' | 'tap'

export type EntryStatus = 'answering' | 'queued' | 'wrong' | 'correct' | 'skipped'

/** 이번 라운드에서 손든 팀 한 건. entries 배열의 순서가 곧 손든 순서입니다. */
export interface RaiseEntry {
  teamId: string
  status: EntryStatus
  /** 관리자가 이 건의 차감을 복구했는지 (중복 복구 방지) */
  refunded: boolean
  /** 터치 대결의 팀 합계. 거수 모드에서는 null. */
  taps: number | null
}

export interface Round {
  /** 0 이면 아직 한 번도 열리지 않음 */
  id: number
  status: RoundStatus
  mode: RoundMode
  /** 터치 대결 시간(초) */
  tapSeconds: number
  /** 카운트다운이 끝나고 시작되는 시각. 이 전에는 거수·터치가 거절됩니다. */
  startsAt: number | null
  /** 터치 대결이 끝나는 시각. 거수 모드에서는 null. */
  endsAt: number | null
  /** 터치 대결 집계가 끝나 줄이 정해졌는지 */
  tapFinalized: boolean
}

export interface Team {
  name: string
  /** 지금까지 사용한 횟수. 남은 횟수는 maxRaises - used 로 계산합니다. */
  used: number
}

export interface GameState {
  /** 팀당 거수 가능 총 횟수 */
  maxRaises: number
  round: Round
  /** 현재 라운드에서 손든 순서 */
  entries: RaiseEntry[]
  teams: Record<string, Team>
}

export const DEFAULT_MAX_RAISES = 3
export const MAX_RAISES_LIMIT = 99
export const MAX_TEAM_NAME_LENGTH = 12

export const COUNTDOWN_MS = 5000
/**
 * 터치 대결 종료 후 값을 받아 주는 여유 시간. 이 시간이 지나야 집계합니다.
 * 폰은 끝난 뒤 0~1초 사이에 흩어서 한 번 보내고, 실패하면 이 시간 안에서 다시 보냅니다.
 */
export const TAP_GRACE_MS = 3000
/** 1인당 초당 인정 터치 수 */
export const TAP_RATE_PER_SEC = 10
/** 시작 직후 시계 차이를 감안한 여유 터치 수 */
export const TAP_SLACK = 10
export const TAP_SECONDS_MIN = 3
export const TAP_SECONDS_MAX = 30
export const DEFAULT_TAP_SECONDS = 5
/** 팀당 인정하는 기기 수 (한 테이블 7~9명 + 여유) */
export const MAX_TAP_DEVICES_PER_TEAM = 12

export type RaiseFailure =
  | 'no-game'
  | 'no-team'
  | 'closed'
  | 'stale-round'
  | 'already-raised'
  | 'no-remaining'
  | 'not-started'
  | 'tap-mode'
export type RaiseResult = { ok: true; answering: boolean } | { ok: false; reason: RaiseFailure }

const ENTRY_STATUSES: EntryStatus[] = ['answering', 'queued', 'wrong', 'correct', 'skipped']

export function createInitialState(maxRaises = DEFAULT_MAX_RAISES): GameState {
  return {
    maxRaises: clampMaxRaises(maxRaises),
    round: initialRound(),
    entries: [],
    teams: {},
  }
}

function initialRound(): Round {
  return {
    id: 0,
    status: 'closed',
    mode: 'raise',
    tapSeconds: DEFAULT_TAP_SECONDS,
    startsAt: null,
    endsAt: null,
    tapFinalized: false,
  }
}

export function clampTapSeconds(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TAP_SECONDS
  return Math.min(TAP_SECONDS_MAX, Math.max(TAP_SECONDS_MIN, Math.round(value)))
}

/**
 * 라운드의 시간 단계.
 *   countdown: 시작 전 카운트다운 / running: 거수·연타 가능 /
 *   tallying: 터치 대결이 끝나고 집계 대기 / decided: 터치 대결 줄이 정해짐 / closed: 열려 있지 않음
 */
export type RoundTiming = 'closed' | 'countdown' | 'running' | 'tallying' | 'decided'
export function roundTiming(round: Round, now: number): RoundTiming {
  if (round.status !== 'open') return 'closed'
  if (round.startsAt !== null && now < round.startsAt) return 'countdown'
  if (round.mode === 'raise') return 'running'
  if (round.tapFinalized) return 'decided'
  if (round.endsAt === null || now < round.endsAt) return 'running'
  return 'tallying'
}

/** DB 에서 읽은 값(필드 누락 가능)을 안전한 GameState 로 보정합니다. */
export function normalizeGame(raw: unknown): GameState | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const r = raw as Record<string, any>
  const teams: Record<string, Team> = {}
  for (const [id, t] of Object.entries(r.teams ?? {})) {
    const team = t as Record<string, unknown>
    teams[id] = {
      name: typeof team?.name === 'string' ? team.name : id,
      used: toInt(team?.used, 0),
    }
  }
  const entries: RaiseEntry[] = (Array.isArray(r.entries) ? r.entries : [])
    .filter((e: any) => typeof e?.teamId === 'string')
    .map((e: any) => ({
      teamId: e.teamId as string,
      status: ENTRY_STATUSES.includes(e.status) ? (e.status as EntryStatus) : 'queued',
      refunded: e.refunded === true,
      taps: typeof e.taps === 'number' ? e.taps : null,
    }))
  const nullableTime = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  return {
    maxRaises: clampMaxRaises(toInt(r.maxRaises, DEFAULT_MAX_RAISES)),
    round: {
      id: toInt(r.round?.id, 0),
      status: r.round?.status === 'open' ? 'open' : 'closed',
      mode: r.round?.mode === 'tap' ? 'tap' : 'raise',
      tapSeconds: clampTapSeconds(toInt(r.round?.tapSeconds, DEFAULT_TAP_SECONDS)),
      startsAt: nullableTime(r.round?.startsAt),
      endsAt: nullableTime(r.round?.endsAt),
      tapFinalized: r.round?.tapFinalized === true,
    },
    entries,
    teams,
  }
}

/** 팀 이름 → DB 키. 같은 이름은 같은 팀으로 합쳐집니다. (대소문자·공백 무시) */
export function teamIdOf(name: string): string {
  return cleanTeamName(name).toLowerCase().replace(/[.$#[\]/]/g, '_')
}

export function cleanTeamName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').slice(0, MAX_TEAM_NAME_LENGTH)
}

export function remainingOf(state: GameState, teamId: string): number {
  const team = state.teams[teamId]
  if (!team) return 0
  return Math.max(0, state.maxRaises - team.used)
}

/** 지금 답변 중인 건. 없으면 null. */
export function answeringEntry(state: GameState): RaiseEntry | null {
  return state.entries.find((e) => e.status === 'answering') ?? null
}

/** 대기 중인 건들 (다음에 답변할 순서대로). */
export function queuedEntries(state: GameState): RaiseEntry[] {
  return state.entries.filter((e) => e.status === 'queued')
}

/** 팀의 대기 순번. 1 이 다음 차례입니다. 대기 중이 아니면 null. */
export function queuePosition(state: GameState, teamId: string): number | null {
  const index = queuedEntries(state).findIndex((e) => e.teamId === teamId)
  return index === -1 ? null : index + 1
}

export function entryOf(state: GameState, teamId: string): RaiseEntry | null {
  return state.entries.find((e) => e.teamId === teamId) ?? null
}

export function joinTeam(state: GameState, name: string): { state: GameState; teamId: string | null } {
  const clean = cleanTeamName(name)
  const teamId = teamIdOf(clean)
  if (!teamId) return { state, teamId: null }
  if (state.teams[teamId]) return { state, teamId }
  return {
    state: { ...state, teams: { ...state.teams, [teamId]: { name: clean, used: 0 } } },
    teamId,
  }
}

/**
 * 거수. 열려 있는 라운드에서 팀당 한 번 가능하며, 손든 순서대로 줄에 들어갑니다.
 * 답변 중인 팀이 없으면 바로 답변 중이 되고 횟수가 1 차감됩니다. 이미 답변 중인 팀이 있으면 대기합니다.
 */
export function raise(
  state: GameState,
  teamId: string,
  roundId: number,
  now: number,
): { state: GameState; result: RaiseResult } {
  const fail = (reason: RaiseFailure) => ({ state, result: { ok: false, reason } as const })
  const team = state.teams[teamId]
  if (!team) return fail('no-team')
  if (state.round.status !== 'open') return fail('closed')
  if (state.round.id !== roundId) return fail('stale-round')
  if (state.round.mode === 'tap') return fail('tap-mode')
  if (state.round.startsAt !== null && now < state.round.startsAt) return fail('not-started')
  if (entryOf(state, teamId)) return fail('already-raised')
  if (remainingOf(state, teamId) <= 0) return fail('no-remaining')

  const answering = answeringEntry(state) === null
  return {
    state: {
      ...state,
      entries: [...state.entries, { teamId, status: answering ? 'answering' : 'queued', refunded: false, taps: null }],
      teams: answering ? { ...state.teams, [teamId]: { ...team, used: team.used + 1 } } : state.teams,
    },
    result: { ok: true, answering },
  }
}

/**
 * 답변 중인 팀이 없을 때 대기 1순위를 답변 중으로 올리고 차감합니다.
 * 그 사이 총 횟수가 줄어 횟수가 없어진 팀은 건너뜁니다(skipped).
 */
function promoteNext(state: GameState): GameState {
  const entries = state.entries.map((e) => ({ ...e }))
  const teams = { ...state.teams }
  for (const entry of entries) {
    if (entry.status !== 'queued') continue
    const team = teams[entry.teamId]
    if (team && state.maxRaises - team.used > 0) {
      entry.status = 'answering'
      teams[entry.teamId] = { ...team, used: team.used + 1 }
      break
    }
    entry.status = 'skipped'
  }
  return { ...state, entries, teams }
}

/** 오답: 답변 중인 팀을 오답 처리하고 다음 순서의 팀을 올립니다. */
export function markWrong(state: GameState): GameState {
  if (state.round.status !== 'open' || !answeringEntry(state)) return state
  const marked: GameState = {
    ...state,
    entries: state.entries.map((e) => (e.status === 'answering' ? { ...e, status: 'wrong' } : e)),
  }
  return promoteNext(marked)
}

/** 정답: 답변 중인 팀을 정답 처리하고 라운드를 마칩니다. */
export function markCorrect(state: GameState): GameState {
  if (state.round.status !== 'open' || !answeringEntry(state)) return state
  return {
    ...state,
    round: { ...state.round, status: 'closed' },
    entries: state.entries.map((e) => (e.status === 'answering' ? { ...e, status: 'correct' } : e)),
  }
}

export interface OpenRoundOptions {
  mode: RoundMode
  tapSeconds: number
}

/** 다음 문제를 엽니다. 카운트다운(COUNTDOWN_MS) 뒤에 시작됩니다. */
export function openRound(state: GameState, options: OpenRoundOptions, now: number): GameState {
  const tapSeconds = clampTapSeconds(options.tapSeconds)
  return {
    ...state,
    round: timedRound({ ...state.round, id: state.round.id + 1, mode: options.mode, tapSeconds }, now),
    entries: [],
  }
}

/** 라운드를 열린 상태로 두고 카운트다운부터 다시 시작하도록 시각을 정합니다. */
function timedRound(round: Round, now: number): Round {
  const startsAt = now + COUNTDOWN_MS
  return {
    ...round,
    status: 'open',
    startsAt,
    endsAt: round.mode === 'tap' ? startsAt + round.tapSeconds * 1000 : null,
    tapFinalized: false,
  }
}

/**
 * 이번 문제를 처음부터 다시 시작합니다. (잘못 눌렀거나 시작 전에 눌린 경우)
 * 이번 문제에서 차감된 횟수를 모두 되돌리고(이미 복구한 건 제외) 손든 줄을 지웁니다.
 * 문제 번호는 그대로이고, 종료된 상태였다면 다시 열립니다.
 */
export function restartRound(state: GameState, now: number): GameState {
  if (state.round.id === 0) return state
  const teams = { ...state.teams }
  for (const e of state.entries) {
    const charged = e.status === 'answering' || e.status === 'wrong' || e.status === 'correct'
    const team = teams[e.teamId]
    if (charged && !e.refunded && team && team.used > 0) teams[e.teamId] = { ...team, used: team.used - 1 }
  }
  return { ...state, round: timedRound(state.round, now), entries: [], teams }
}

// ───────────── 터치 대결 (로컬 데모용. 서버 규칙은 schema.sql 의 submit_taps / finalize_taps) ─────────────

/** 기기별 누적 터치 수. 화면에는 공개하지 않고 집계에만 씁니다. */
export interface TapLedger {
  roundId: number
  devices: Record<string, { teamId: string; count: number; updatedAt: number }>
}

export type TapFailure = 'closed' | 'out-of-time' | 'bad-request' | 'team-full'

/** 이 시점까지 한 기기가 낼 수 있는 최대 누적 터치 수 */
export function tapCap(round: Round, now: number): number {
  if (round.startsAt === null || round.endsAt === null) return 0
  const elapsed = Math.max(0, Math.min(now, round.endsAt) - round.startsAt) / 1000
  return Math.min(round.tapSeconds * TAP_RATE_PER_SEC, Math.ceil(elapsed * TAP_RATE_PER_SEC) + TAP_SLACK)
}

export function submitTaps(
  state: GameState,
  ledger: TapLedger,
  input: { deviceId: string; teamId: string; roundId: number; count: number },
  now: number,
): { ledger: TapLedger; failure: TapFailure | null } {
  const r = state.round
  const fail = (failure: TapFailure) => ({ ledger, failure })
  if (r.mode !== 'tap' || r.status !== 'open' || r.id !== input.roundId || r.tapFinalized) return fail('closed')
  if (r.startsAt === null || r.endsAt === null || now < r.startsAt || now > r.endsAt + TAP_GRACE_MS) {
    return fail('out-of-time')
  }
  if (input.deviceId.length < 8 || input.deviceId.length > 64 || !state.teams[input.teamId]) return fail('bad-request')

  const base: TapLedger = ledger.roundId === r.id ? ledger : { roundId: r.id, devices: {} }
  const existing = base.devices[input.deviceId]
  if (!existing) {
    const devices = Object.values(base.devices).filter((d) => d.teamId === input.teamId).length
    if (devices >= MAX_TAP_DEVICES_PER_TEAM) return fail('team-full')
  }
  const count = Math.min(Math.max(0, Math.trunc(input.count) || 0), tapCap(r, now))
  const prev = existing ?? { teamId: input.teamId, count: 0, updatedAt: now }
  const next = count > prev.count ? { ...prev, count, updatedAt: now } : prev
  return { ledger: { ...base, devices: { ...base.devices, [input.deviceId]: next } }, failure: null }
}

/** 터치 대결 집계. 종료 + 여유 시간이 지난 뒤 한 번만 줄을 정하고 1순위를 답변 중으로 올립니다. */
export function finalizeTaps(state: GameState, ledger: TapLedger, roundId: number, now: number): GameState {
  const r = state.round
  if (r.mode !== 'tap' || r.status !== 'open' || r.id !== roundId || r.tapFinalized) return state
  if (r.endsAt === null || now < r.endsAt + TAP_GRACE_MS) return state

  const totals = new Map<string, { total: number; lastAt: number }>()
  if (ledger.roundId === roundId) {
    for (const d of Object.values(ledger.devices)) {
      if (!state.teams[d.teamId]) continue
      const t = totals.get(d.teamId) ?? { total: 0, lastAt: 0 }
      totals.set(d.teamId, { total: t.total + d.count, lastAt: Math.max(t.lastAt, d.updatedAt) })
    }
  }
  const entries: RaiseEntry[] = [...totals.entries()]
    .filter(([, t]) => t.total > 0)
    .sort(([a, x], [b, y]) => y.total - x.total || x.lastAt - y.lastAt || a.localeCompare(b))
    .map(([teamId, t]) => ({ teamId, status: 'queued', refunded: false, taps: t.total }))
  return promoteNext({ ...state, round: { ...r, tapFinalized: true }, entries })
}

export function closeRound(state: GameState): GameState {
  return { ...state, round: { ...state.round, status: 'closed' } }
}

/** 팀당 총 횟수 변경. 이미 쓴 횟수(used)는 유지하고 남은 횟수만 다시 계산됩니다. */
export function setMaxRaises(state: GameState, value: number): GameState {
  return { ...state, maxRaises: clampMaxRaises(value) }
}

/** 이번 라운드에서 차감된 팀의 횟수를 1회 복구합니다. (건당 한 번) */
export function refundTeam(state: GameState, teamId: string): GameState {
  const entry = entryOf(state, teamId)
  const team = state.teams[teamId]
  const charged = entry && (entry.status === 'answering' || entry.status === 'wrong' || entry.status === 'correct')
  if (!entry || !team || !charged || entry.refunded || team.used <= 0) return state
  return {
    ...state,
    entries: state.entries.map((e) => (e.teamId === teamId ? { ...e, refunded: true } : e)),
    teams: { ...state.teams, [teamId]: { ...team, used: team.used - 1 } },
  }
}

/**
 * 한 팀의 남은 횟수를 delta 만큼 조정합니다. 남은 횟수는 0 이상 팀당 총 횟수 이하로 제한됩니다.
 * (총 횟수보다 더 주려면 팀당 총 횟수를 올립니다.) 변화가 없으면 같은 상태를 돌려줍니다.
 */
export function adjustTeam(state: GameState, teamId: string, delta: number): GameState {
  const team = state.teams[teamId]
  if (!team || !Number.isFinite(delta)) return state
  const current = remainingOf(state, teamId)
  const target = Math.min(state.maxRaises, Math.max(0, current + Math.trunc(delta)))
  if (target === current) return state
  return { ...state, teams: { ...state.teams, [teamId]: { ...team, used: state.maxRaises - target } } }
}

export function removeTeam(state: GameState, teamId: string): GameState {
  if (!state.teams[teamId]) return state
  const teams = { ...state.teams }
  delete teams[teamId]
  const wasAnswering = answeringEntry(state)?.teamId === teamId
  const removed: GameState = { ...state, teams, entries: state.entries.filter((e) => e.teamId !== teamId) }
  return wasAnswering && state.round.status === 'open' ? promoteNext(removed) : removed
}

/** 팀은 유지하고 사용 횟수와 라운드만 처음 상태로. */
export function resetUsage(state: GameState): GameState {
  const teams: Record<string, Team> = {}
  for (const [id, t] of Object.entries(state.teams)) teams[id] = { ...t, used: 0 }
  return { ...state, teams, round: createInitialState().round, entries: [] }
}

export function clampMaxRaises(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_RAISES
  return Math.min(MAX_RAISES_LIMIT, Math.max(0, Math.round(value)))
}

function toInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
}
