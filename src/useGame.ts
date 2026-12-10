import { computed, ref, shallowRef } from 'vue'
import { getBackend, type AdminResult } from './backend'
import type { GameState } from './core/game'

const PIN_KEY = 'hand-raise:admin-pin'

const state = shallowRef<GameState | null>(null)
const loaded = ref(false)
const connected = ref(false)
const adminUnlocked = ref(false)
let adminPin = ''
let started = false

function start() {
  if (started) return
  started = true
  const backend = getBackend()
  backend.subscribe((next) => {
    state.value = next
    loaded.value = true
  })
  backend.onConnection((value) => {
    connected.value = value
  })
}

function storePin(pin: string | null) {
  try {
    if (pin) sessionStorage.setItem(PIN_KEY, pin)
    else sessionStorage.removeItem(PIN_KEY)
  } catch {
    /* 새로고침하면 PIN 을 다시 입력하면 됩니다. */
  }
}

function lockAdmin() {
  adminPin = ''
  adminUnlocked.value = false
  storePin(null)
}

/** PIN 을 서버로 보내 확인합니다. 통과해야만 관리자 화면이 열립니다. */
async function unlockAdmin(pin: string): Promise<AdminResult> {
  const result = await getBackend().admin.verify(pin)
  if (result.ok) {
    adminPin = pin
    adminUnlocked.value = true
    storePin(pin)
  }
  return result
}

/** 새로고침 후, 같은 탭에서 입력했던 PIN 을 서버에 다시 확인합니다. */
async function restoreAdmin(): Promise<void> {
  let saved: string | null = null
  try {
    saved = sessionStorage.getItem(PIN_KEY)
  } catch {
    /* 무시 */
  }
  if (saved) await unlockAdmin(saved)
}

/** 관리자 동작 공통 처리. PIN 이 거부되면 다시 잠급니다. */
async function adminCall(fn: (pin: string) => Promise<AdminResult>): Promise<AdminResult> {
  const result = await fn(adminPin)
  if (!result.ok && (result.reason === 'bad-pin' || result.reason === 'locked')) lockAdmin()
  return result
}

export function useGame() {
  start()
  const backend = getBackend()

  return {
    state,
    loaded,
    connected,
    isDemo: backend.kind === 'local',
    teams: computed(() =>
      Object.entries(state.value?.teams ?? {}).map(([id, team]) => ({ id, ...team })),
    ),

    join: (name: string) => backend.join(name),
    raise: (teamId: string, roundId: number) => backend.raise(teamId, roundId),

    adminUnlocked,
    unlockAdmin,
    restoreAdmin,
    lockAdmin,
    openRound: () => adminCall(backend.admin.openRound),
    restartRound: () => adminCall(backend.admin.restartRound),
    closeRound: () => adminCall(backend.admin.closeRound),
    setMaxRaises: (value: number) => adminCall((pin) => backend.admin.setMaxRaises(pin, value)),
    markWrong: () => adminCall(backend.admin.markWrong),
    markCorrect: () => adminCall(backend.admin.markCorrect),
    adjustTeam: (teamId: string, delta: number) =>
      adminCall((pin) => backend.admin.adjustTeam(pin, teamId, delta)),
    refundTeam: (teamId: string) => adminCall((pin) => backend.admin.refundTeam(pin, teamId)),
    removeTeam: (teamId: string) => adminCall((pin) => backend.admin.removeTeam(pin, teamId)),
    resetUsage: () => adminCall(backend.admin.resetUsage),
    resetAll: () => adminCall(backend.admin.resetAll),
  }
}
