import { createClient } from '@supabase/supabase-js'
import {
  clampTapSeconds,
  DEFAULT_TAP_SECONDS,
  type EntryStatus,
  type GameState,
  type RaiseFailure,
  type RaiseResult,
} from '../core/game'
import { getDeviceId } from './device'
import type { AdminFailure, AdminResult, Backend, JoinFailure, JoinResult } from './types'

interface GameRow {
  max_raises: number
  round_id: number
  round_status: string
  // 아래는 카운트다운·터치 대결 추가 후의 열. 서버 SQL 이 예전이면 없을 수 있습니다.
  mode?: string
  tap_seconds?: number
  tap_finalized?: boolean
  /** get_state 는 ms 숫자, 테이블 직접 조회는 ISO 문자열 */
  starts_at?: number | string | null
  ends_at?: number | string | null
}
interface RaiseRow {
  team_id: string
  status: EntryStatus
  refunded: boolean
  taps?: number | null
}
interface TeamRow {
  id: string
  name: string
  used: number
}

function toState(game: GameRow, teams: TeamRow[], raises: RaiseRow[]): GameState {
  return {
    maxRaises: game.max_raises,
    round: {
      id: game.round_id,
      status: game.round_status === 'open' ? 'open' : 'closed',
      mode: game.mode === 'tap' ? 'tap' : 'raise',
      tapSeconds: clampTapSeconds(game.tap_seconds ?? DEFAULT_TAP_SECONDS),
      startsAt: toTime(game.starts_at),
      endsAt: toTime(game.ends_at),
      tapFinalized: game.tap_finalized === true,
    },
    entries: raises.map((r) => ({
      teamId: r.team_id,
      status: r.status,
      refunded: r.refunded,
      taps: typeof r.taps === 'number' ? r.taps : null,
    })),
    teams: Object.fromEntries(teams.map((t) => [t.id, { name: t.name, used: t.used }])),
  }
}

function toTime(value: number | string | null | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const t = Date.parse(value)
    return Number.isNaN(t) ? null : t
  }
  return null
}

const RAISE_FAILURES: RaiseFailure[] = [
  'no-game',
  'no-team',
  'closed',
  'stale-round',
  'already-raised',
  'no-remaining',
  'not-started',
  'tap-mode',
]
const ADMIN_FAILURES: AdminFailure[] = ['bad-pin', 'locked']
const JOIN_FAILURES: JoinFailure[] = ['empty-name', 'too-many-teams']

/**
 * 예비 자동 갱신 간격. 실시간 알림이 잘 오면 거의 쓰이지 않으므로 길게(서버 부담 최소),
 * 실시간 연결이 끊기면 짧게 해서 화면이 빨리 따라잡게 합니다. 폰마다 ±20% 흩뜨립니다.
 */
const POLL_MS = 10_000
const POLL_FAST_MS = 2_500
/** 변경 알림을 받은 뒤 다시 읽기까지의 지연: 최소 + 무작위(0~SPREAD). */
const LOAD_DELAY_MIN_MS = 40
const LOAD_DELAY_SPREAD_MS = 260

export function createSupabaseBackend(url: string, anonKey: string): Backend {
  const client = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })

  let realtimeOk = false
  let fetchOk = true
  const connListeners = new Set<(connected: boolean) => void>()
  const emitConnection = () => connListeners.forEach((fn) => fn(realtimeOk && fetchOk))

  async function call(fn: string, args: Record<string, unknown>): Promise<Record<string, any>> {
    const { data, error } = await client.rpc(fn, args)
    if (error) throw new Error(error.message)
    return (data ?? {}) as Record<string, any>
  }

  // 서버 시계와의 차이. 왕복 시간이 가장 짧았던 측정값을 씁니다. (카운트다운이 기기마다 어긋나지 않도록)
  let clockOffset = 0
  let bestRtt = Number.POSITIVE_INFINITY
  function updateClock(serverNow: unknown, sentAt: number, receivedAt: number) {
    if (typeof serverNow !== 'number' || !Number.isFinite(serverNow)) return
    const rtt = receivedAt - sentAt
    // 오래된 측정값이 계속 이기지 않도록 기준을 조금씩 느슨하게 합니다.
    bestRtt += 50
    if (rtt > bestRtt) return
    bestRtt = rtt
    clockOffset = serverNow - (sentAt + receivedAt) / 2
  }
  const deviceId = getDeviceId()

  async function adminCall(fn: string, args: Record<string, unknown>): Promise<AdminResult> {
    try {
      const res = await call(fn, args)
      if (res.ok === true) return { ok: true }
      const reason = ADMIN_FAILURES.find((r) => r === res.reason)
      return { ok: false, reason: reason ?? 'error' }
    } catch {
      return { ok: false, reason: 'error' }
    }
  }

  interface Snapshot {
    game: GameRow
    teams: TeamRow[]
    raises: RaiseRow[]
  }

  /** 한 번의 요청(get_state)으로 읽습니다. 함수가 없거나 실패하면 예전처럼 세 번 읽어 대신합니다. */
  async function fetchSnapshot(): Promise<Snapshot | null | 'error'> {
    const sentAt = Date.now()
    const { data, error } = await client.rpc('get_state')
    if (!error && data && typeof data === 'object') {
      const d = data as {
        game: GameRow | null
        teams: TeamRow[] | null
        raises: RaiseRow[] | null
        server_now?: number
      }
      updateClock(d.server_now, sentAt, Date.now())
      return d.game ? { game: d.game, teams: d.teams ?? [], raises: d.raises ?? [] } : null
    }
    const [game, teams, raises] = await Promise.all([
      client.from('game').select('*').eq('id', 1).maybeSingle(),
      client.from('teams').select('id,name,used'),
      client.from('raises').select('team_id,status,refunded').order('id'),
    ])
    if (game.error || teams.error || raises.error) return 'error'
    return game.data
      ? { game: game.data as GameRow, teams: (teams.data ?? []) as TeamRow[], raises: (raises.data ?? []) as RaiseRow[] }
      : null
  }

  return {
    kind: 'supabase',

    subscribe(onState) {
      let seq = 0
      let stopped = false
      let timer: ReturnType<typeof setTimeout> | undefined

      // 변경 알림이 몰려도 한 번만 다시 읽도록 잠깐 모읍니다. 오래된 응답은 버립니다.
      async function load() {
        const mine = ++seq
        const snapshot = await fetchSnapshot()
        if (stopped || mine !== seq) return
        const failed = snapshot === 'error'
        if (failed !== !fetchOk) {
          fetchOk = !failed
          emitConnection()
        }
        if (failed) return
        onState(snapshot ? toState(snapshot.game, snapshot.teams, snapshot.raises) : null)
      }
      // 접속자 전원이 같은 순간에 다시 읽지 않도록 변경 알림 뒤 읽는 시점을 조금씩 흩뜨립니다.
      const scheduleLoad = () => {
        clearTimeout(timer)
        timer = setTimeout(load, LOAD_DELAY_MIN_MS + Math.random() * LOAD_DELAY_SPREAD_MS)
      }

      let pollTimer: ReturnType<typeof setTimeout> | undefined
      const channel = client
        .channel('hand-raise-state')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'game' }, scheduleLoad)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'teams' }, scheduleLoad)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'raises' }, scheduleLoad)
        .subscribe((status) => {
          const was = realtimeOk
          realtimeOk = status === 'SUBSCRIBED'
          emitConnection()
          if (was !== realtimeOk) schedulePoll() // 끊기면 바로 짧은 간격으로, 다시 붙으면 긴 간격으로
          if (realtimeOk) void load() // 재연결 직후 놓친 변경을 따라잡습니다.
        })

      function schedulePoll() {
        clearTimeout(pollTimer)
        if (stopped) return
        const base = realtimeOk ? POLL_MS : POLL_FAST_MS
        pollTimer = setTimeout(() => {
          void load()
          schedulePoll()
        }, base * (0.8 + Math.random() * 0.4))
      }
      schedulePoll()
      const onVisible = () => document.visibilityState === 'visible' && void load()
      document.addEventListener('visibilitychange', onVisible)
      void load()

      return () => {
        stopped = true
        clearTimeout(timer)
        clearTimeout(pollTimer)
        document.removeEventListener('visibilitychange', onVisible)
        void client.removeChannel(channel)
      }
    },

    onConnection(cb) {
      connListeners.add(cb)
      cb(realtimeOk && fetchOk)
      return () => connListeners.delete(cb)
    },

    async join(name): Promise<JoinResult> {
      try {
        const res = await call('join_team', { p_name: name })
        if (res.ok === true && typeof res.team_id === 'string') return { ok: true, teamId: res.team_id }
        return { ok: false, reason: JOIN_FAILURES.find((r) => r === res.reason) ?? 'error' }
      } catch {
        return { ok: false, reason: 'error' }
      }
    },

    now: () => Date.now() + clockOffset,

    async submitTaps(teamId, roundId, count) {
      try {
        await call('submit_taps', { p_device_id: deviceId, p_team_id: teamId, p_round_id: roundId, p_count: count })
        return true
      } catch {
        return false
      }
    },

    async finalizeTaps(roundId) {
      try {
        await call('finalize_taps', { p_round_id: roundId })
      } catch {
        /* 다른 기기나 다음 시도가 집계합니다. */
      }
    },

    async raise(teamId, roundId): Promise<RaiseResult> {
      const res = await call('raise_hand', { p_team_id: teamId, p_round_id: roundId })
      if (res.ok === true) return { ok: true, answering: res.answering === true }
      return { ok: false, reason: RAISE_FAILURES.find((r) => r === res.reason) ?? 'no-game' }
    },

    admin: {
      verify: (pin) => adminCall('admin_verify', { p_pin: pin }),
      openRound: (pin, options) =>
        adminCall('admin_open_round', { p_pin: pin, p_mode: options.mode, p_tap_seconds: options.tapSeconds }),
      closeRound: (pin) => adminCall('admin_close_round', { p_pin: pin }),
      restartRound: (pin) => adminCall('admin_restart_round', { p_pin: pin }),
      markWrong: (pin) => adminCall('admin_mark_wrong', { p_pin: pin }),
      markCorrect: (pin) => adminCall('admin_mark_correct', { p_pin: pin }),
      setMaxRaises: (pin, value) => adminCall('admin_set_max_raises', { p_pin: pin, p_value: value }),
      refundTeam: (pin, teamId) => adminCall('admin_refund_team', { p_pin: pin, p_team_id: teamId }),
      adjustTeam: (pin, teamId, delta) =>
        adminCall('admin_adjust_team', { p_pin: pin, p_team_id: teamId, p_delta: delta }),
      removeTeam: (pin, teamId) => adminCall('admin_remove_team', { p_pin: pin, p_team_id: teamId }),
      resetUsage: (pin) => adminCall('admin_reset_usage', { p_pin: pin }),
      resetAll: (pin) => adminCall('admin_reset_all', { p_pin: pin }),
    },
  }
}
