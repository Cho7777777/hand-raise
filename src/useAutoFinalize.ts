import { watch } from 'vue'
import { TAP_GRACE_MS } from './core/game'
import { useGame } from './useGame'

/**
 * 터치 대결이 끝나면(종료 + 여유 시간) 서버에 집계를 요청합니다. 집계는 처음 한 번만 효과가 있습니다.
 * 관리자·대형 화면은 바로(delay 0), 참가자 폰은 그 둘이 이미 했을 가능성이 크므로 늦게·흩어서 부릅니다.
 * 아직 집계되지 않았으면 2초마다 다시 시도합니다.
 */
export function useAutoFinalize(minDelayMs: number, spreadMs: number) {
  const { state, now, finalizeTaps } = useGame()
  let key = ''
  let nextAt = 0

  watch(now, (t) => {
    const r = state.value?.round
    if (!r || r.mode !== 'tap' || r.status !== 'open' || r.tapFinalized || r.endsAt === null) return
    const k = `${r.id}:${r.startsAt}`
    if (k !== key) {
      key = k
      nextAt = r.endsAt + TAP_GRACE_MS + minDelayMs + Math.random() * spreadMs
    }
    if (t < nextAt) return
    nextAt = t + 2000
    void finalizeTaps(r.id)
  })
}
