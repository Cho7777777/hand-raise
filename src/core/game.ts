/**
 * 게임 상태와 규칙. 외부(서버·DOM)에 의존하지 않는 순수 함수만 둡니다.
 * 실제 서버 규칙은 supabase/schema.sql 에 있고, 이 파일은 타입과 로컬 데모 모드가 함께 씁니다.
 * 모든 함수는 새 상태를 반환하며 입력을 변경하지 않습니다.
 *
 * 한 라운드의 흐름
 *   - 라운드가 열려 있는 동안 팀은 한 번씩 손들 수 있고, 손든 순서대로 줄(entries)이 만들어집니다.
 *   - 가장 먼저 손든 팀이 "답변 중"이 되며 이때 횟수가 1 차감됩니다.
 *   - 관리자가 오답 처리하면 다음 순서의 팀이 답변 중이 되고(차감), 정답 처리하면 라운드가 끝납니다.
 */

export type RoundStatus = 'closed' | 'open'

export type EntryStatus = 'answering' | 'queued' | 'wrong' | 'correct' | 'skipped'

/** 이번 라운드에서 손든 팀 한 건. entries 배열의 순서가 곧 손든 순서입니다. */
export interface RaiseEntry {
  teamId: string
  status: EntryStatus
  /** 관리자가 이 건의 차감을 복구했는지 (중복 복구 방지) */
  refunded: boolean
}

export interface Round {
  /** 0 이면 아직 한 번도 열리지 않음 */
  id: number
  status: RoundStatus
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

export type RaiseFailure =
  | 'no-game'
  | 'no-team'
  | 'closed'
  | 'stale-round'
  | 'already-raised'
  | 'no-remaining'
export type RaiseResult = { ok: true; answering: boolean } | { ok: false; reason: RaiseFailure }

const ENTRY_STATUSES: EntryStatus[] = ['answering', 'queued', 'wrong', 'correct', 'skipped']

export function createInitialState(maxRaises = DEFAULT_MAX_RAISES): GameState {
  return {
    maxRaises: clampMaxRaises(maxRaises),
    round: { id: 0, status: 'closed' },
    entries: [],
    teams: {},
  }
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
    }))
  return {
    maxRaises: clampMaxRaises(toInt(r.maxRaises, DEFAULT_MAX_RAISES)),
    round: {
      id: toInt(r.round?.id, 0),
      status: r.round?.status === 'open' ? 'open' : 'closed',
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
): { state: GameState; result: RaiseResult } {
  const fail = (reason: RaiseFailure) => ({ state, result: { ok: false, reason } as const })
  const team = state.teams[teamId]
  if (!team) return fail('no-team')
  if (state.round.status !== 'open') return fail('closed')
  if (state.round.id !== roundId) return fail('stale-round')
  if (entryOf(state, teamId)) return fail('already-raised')
  if (remainingOf(state, teamId) <= 0) return fail('no-remaining')

  const answering = answeringEntry(state) === null
  return {
    state: {
      ...state,
      entries: [...state.entries, { teamId, status: answering ? 'answering' : 'queued', refunded: false }],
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

export function openRound(state: GameState): GameState {
  return { ...state, round: { id: state.round.id + 1, status: 'open' }, entries: [] }
}

/**
 * 이번 문제를 처음부터 다시 시작합니다. (잘못 눌렀거나 시작 전에 눌린 경우)
 * 이번 문제에서 차감된 횟수를 모두 되돌리고(이미 복구한 건 제외) 손든 줄을 지웁니다.
 * 문제 번호는 그대로이고, 종료된 상태였다면 다시 열립니다.
 */
export function restartRound(state: GameState): GameState {
  if (state.round.id === 0) return state
  const teams = { ...state.teams }
  for (const e of state.entries) {
    const charged = e.status === 'answering' || e.status === 'wrong' || e.status === 'correct'
    const team = teams[e.teamId]
    if (charged && !e.refunded && team && team.used > 0) teams[e.teamId] = { ...team, used: team.used - 1 }
  }
  return { ...state, round: { ...state.round, status: 'open' }, entries: [], teams }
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
