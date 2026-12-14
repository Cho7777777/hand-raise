import {
  adjustTeam,
  closeRound,
  createInitialState,
  finalizeTaps,
  joinTeam,
  normalizeGame,
  openRound,
  markCorrect,
  markWrong,
  raise,
  refundTeam,
  restartRound,
  removeTeam,
  resetUsage,
  setMaxRaises,
  submitTaps,
  type GameState,
  type TapLedger,
  type RaiseResult,
} from '../core/game'
import { getDeviceId } from './device'
import type { AdminResult, Backend, JoinResult } from './types'

const KEY = 'hand-raise:local-game'
const TAP_KEY = 'hand-raise:local-taps'
const DEMO_PIN = (import.meta.env.VITE_ADMIN_PIN as string | undefined)?.trim() || '0000'

/**
 * Supabase 없이 화면을 확인하기 위한 데모용 백엔드.
 * localStorage + BroadcastChannel 로 "같은 브라우저의 탭끼리만" 동기화합니다.
 * PIN 도 브라우저 안에서만 확인하므로 보안 효과가 없습니다. 실제 행사에는 사용할 수 없습니다.
 */
export function createLocalBackend(): Backend {
  const channel = new BroadcastChannel(KEY)
  const listeners = new Set<(state: GameState | null) => void>()

  const read = (): GameState | null => {
    try {
      const text = localStorage.getItem(KEY)
      return text ? normalizeGame(JSON.parse(text)) : null
    } catch {
      return null
    }
  }
  const notify = () => listeners.forEach((fn) => fn(read()))
  channel.onmessage = notify

  const write = (state: GameState) => {
    localStorage.setItem(KEY, JSON.stringify(state))
    channel.postMessage(1)
    notify()
  }
  const current = () => read() ?? createInitialState()

  const readTaps = (): TapLedger => {
    try {
      const text = localStorage.getItem(TAP_KEY)
      return text ? (JSON.parse(text) as TapLedger) : { roundId: 0, devices: {} }
    } catch {
      return { roundId: 0, devices: {} }
    }
  }
  const writeTaps = (ledger: TapLedger) => localStorage.setItem(TAP_KEY, JSON.stringify(ledger))
  const deviceId = getDeviceId()

  const admin = async (pin: string, change?: (state: GameState) => GameState): Promise<AdminResult> => {
    if (pin !== DEMO_PIN) return { ok: false, reason: 'bad-pin' }
    if (change) write(change(current()))
    return { ok: true }
  }

  return {
    kind: 'local',
    subscribe(cb) {
      listeners.add(cb)
      cb(read())
      return () => listeners.delete(cb)
    },
    onConnection(cb) {
      cb(true)
      return () => {}
    },

    async join(name): Promise<JoinResult> {
      const joined = joinTeam(current(), name)
      if (!joined.teamId) return { ok: false, reason: 'empty-name' }
      write(joined.state)
      return { ok: true, teamId: joined.teamId }
    },

    now: () => Date.now(),

    async raise(teamId, roundId): Promise<RaiseResult> {
      const game = read()
      if (!game) return { ok: false, reason: 'no-game' }
      const next = raise(game, teamId, roundId, Date.now())
      if (next.result.ok) write(next.state)
      return next.result
    },

    async submitTaps(teamId, roundId, count) {
      const game = read()
      if (!game) return true
      const next = submitTaps(game, readTaps(), { deviceId, teamId, roundId, count }, Date.now())
      if (!next.failure) writeTaps(next.ledger)
      return true
    },

    async finalizeTaps(roundId) {
      const game = read()
      if (!game) return
      const next = finalizeTaps(game, readTaps(), roundId, Date.now())
      if (next !== game) write(next)
    },

    admin: {
      verify: (pin) => admin(pin),
      openRound: (pin, options) => admin(pin, (s) => openRound(s, options, Date.now())),
      closeRound: (pin) => admin(pin, closeRound),
      restartRound: (pin) => admin(pin, (s) => restartRound(s, Date.now())),
      markWrong: (pin) => admin(pin, markWrong),
      markCorrect: (pin) => admin(pin, markCorrect),
      setMaxRaises: (pin, value) => admin(pin, (s) => setMaxRaises(s, value)),
      refundTeam: (pin, teamId) => admin(pin, (s) => refundTeam(s, teamId)),
      adjustTeam: (pin, teamId, delta) => admin(pin, (s) => adjustTeam(s, teamId, delta)),
      removeTeam: (pin, teamId) => admin(pin, (s) => removeTeam(s, teamId)),
      resetUsage: (pin) => admin(pin, resetUsage),
      resetAll: (pin) => admin(pin, (s) => createInitialState(s.maxRaises)),
    },
  }
}
