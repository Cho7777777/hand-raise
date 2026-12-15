<script setup lang="ts">
import QRCode from 'qrcode'
import { computed, onMounted, ref } from 'vue'
import AppSlogan from '../components/AppSlogan.vue'
import RaiseDots from '../components/RaiseDots.vue'
import { answeringEntry, queuedEntries, remainingOf, roundTiming } from '../core/game'
import { useAutoFinalize } from '../useAutoFinalize'
import { useGame } from '../useGame'

const { state, loaded, teams, isDemo, now } = useGame()
// 터치 대결이 끝나면 바로 집계를 요청합니다.
useAutoFinalize(0, 0)

// 참가자는 해시 없이 기본 주소로 들어오면 됩니다.
const joinUrl = `${location.origin}${location.pathname}`
const qr = ref('')
onMounted(async () => {
  qr.value = await QRCode.toDataURL(joinUrl, {
    width: 720,
    margin: 1,
    color: { dark: '#14142b', light: '#ffffff' },
  })
})

const round = computed(() => state.value?.round ?? null)
const nameOf = (teamId: string) => state.value?.teams[teamId]?.name ?? ''
const answering = computed(() => (state.value ? answeringEntry(state.value) : null))
const answeringName = computed(() => (answering.value ? nameOf(answering.value.teamId) : ''))
const isTap = computed(() => round.value?.mode === 'tap')
const timing = computed(() => (round.value ? roundTiming(round.value, now.value) : 'closed'))
const countdownLeft = computed(() =>
  round.value?.startsAt ? Math.max(1, Math.ceil((round.value.startsAt - now.value) / 1000)) : 0,
)
const tapLeft = computed(() =>
  round.value?.endsAt ? Math.max(0, Math.ceil((round.value.endsAt - now.value) / 1000)) : 0,
)
const tapsLabel = (taps: number | null | undefined) => (typeof taps === 'number' ? `${taps}회` : '')
const correctName = computed(() => {
  const entry = state.value?.entries.find((e) => e.status === 'correct')
  return entry ? nameOf(entry.teamId) : ''
})
/** 다음 차례로 대기 중인 팀들 (손든 순서). */
const upcoming = computed(() =>
  state.value ? queuedEntries(state.value).map((e) => ({ name: nameOf(e.teamId), taps: e.taps })) : [],
)
const phase = computed(() => {
  const r = round.value
  if (!r || r.id === 0) return 'waiting'
  if (r.status === 'open') {
    if (timing.value === 'countdown') return 'countdown'
    if (isTap.value && timing.value === 'running') return 'tapping'
    if (isTap.value && timing.value === 'tallying') return 'tallying'
    return answering.value ? 'answering' : 'open'
  }
  return correctName.value ? 'correct' : 'ended'
})
const onPrimary = computed(() => phase.value === 'answering' || phase.value === 'correct')
const rows = computed(() =>
  teams.value
    .map((t) => ({ ...t, remaining: state.value ? remainingOf(state.value, t.id) : 0 }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ko')),
)
</script>

<template>
  <main class="screen" :class="phase">
    <header>
      <AppSlogan size="lg" :on-primary="onPrimary" />
      <span v-if="isDemo" class="demo">로컬 데모 모드</span>
    </header>

    <section v-if="loaded" class="stage">
      <template v-if="phase === 'waiting'">
        <p class="kicker">오늘의 거수 퀴즈</p>
        <h1>QR 코드를 찍고 팀 이름을 입력해 주세요</h1>
        <div class="qr-wrap">
          <img v-if="qr" :src="qr" alt="참가 QR 코드" />
          <p class="url">{{ joinUrl }}</p>
        </div>
      </template>

      <template v-else-if="phase === 'countdown'">
        <p class="kicker">{{ round?.id }}번 문제</p>
        <h1 class="timer"><span class="timer-num">{{ countdownLeft }}</span>초 뒤 시작</h1>
      </template>

      <template v-else-if="phase === 'tapping'">
        <p class="kicker">{{ round?.id }}번 문제 · 터치 대결</p>
        <h1 class="big">화면을 마구 누르세요!</h1>
        <p class="timer small"><span class="timer-num">{{ tapLeft }}</span>초 남음</p>
      </template>

      <template v-else-if="phase === 'tallying'">
        <p class="kicker">{{ round?.id }}번 문제 · 터치 대결</p>
        <h1 class="big">집계 중…</h1>
      </template>

      <template v-else-if="phase === 'open'">
        <p class="kicker">{{ round?.id }}번 문제</p>
        <h1 class="big">{{ isTap ? '순서에 든 팀이 없어요' : '지금 손을 드세요!' }}</h1>
      </template>

      <template v-else-if="phase === 'answering'">
        <p class="kicker">{{ round?.id }}번 문제 · 답변할 차례</p>
        <h1 class="big winner">{{ answeringName }}</h1>
        <p v-if="isTap && answering?.taps" class="winner-taps">{{ tapsLabel(answering.taps) }}</p>
        <p v-if="upcoming.length" class="next">
          <span class="next-label">다음 순서</span>
          <span v-for="(u, i) in upcoming.slice(0, 4)" :key="u.name" class="next-item">
            {{ i + 1 }}. {{ u.name }}<template v-if="isTap"> · {{ tapsLabel(u.taps) }}</template>
          </span>
          <span v-if="upcoming.length > 4" class="next-item">외 {{ upcoming.length - 4 }}팀</span>
        </p>
      </template>

      <template v-else-if="phase === 'correct'">
        <p class="kicker">{{ round?.id }}번 문제 · 정답!</p>
        <h1 class="big winner">{{ correctName }}</h1>
      </template>

      <template v-else>
        <p class="kicker">{{ round?.id }}번 문제</p>
        <h1 class="big">마감되었습니다</h1>
      </template>
    </section>

    <section v-if="rows.length" class="board">
      <div v-for="t in rows" :key="t.id" class="row" :class="{ me: t.id === answering?.teamId }">
        <span class="name">{{ t.name }}</span>
        <RaiseDots :remaining="t.remaining" :max="state?.maxRaises ?? 0" />
        <span class="count">{{ t.remaining }}</span>
      </div>
    </section>
  </main>
</template>

<style scoped>
.screen {
  min-height: 100dvh;
  padding: 32px clamp(20px, 5vw, 72px);
  display: flex;
  flex-direction: column;
  gap: 28px;
  background: var(--bg);
  transition: background 0.3s;
}
.screen.open {
  background: var(--primary-soft);
}
.screen.answering,
.screen.correct {
  background: var(--primary);
  color: #fff;
}

header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.demo {
  font-size: 14px;
  padding: 6px 12px;
  border-radius: 999px;
  background: #fff4d6;
  color: #8a5a00;
}

.stage {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 16px;
}
.kicker {
  font-size: clamp(22px, 3vw, 36px);
  font-weight: 700;
  color: var(--primary-strong);
}
.answering .kicker,
.correct .kicker {
  color: rgba(255, 255, 255, 0.85);
}
h1 {
  font-size: clamp(26px, 4vw, 52px);
  line-height: 1.25;
  word-break: keep-all;
}
.big {
  font-size: clamp(56px, 11vw, 160px);
  font-weight: 900;
  letter-spacing: -0.02em;
}
.winner {
  max-width: 100%;
  overflow-wrap: anywhere;
}
.next {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  gap: 10px 14px;
  margin-top: 8px;
  font-size: clamp(18px, 2.4vw, 32px);
  font-weight: 700;
}
.next-label {
  opacity: 0.8;
}
.next-item {
  padding: 6px 16px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.2);
}

/* 카운트다운·남은 시간: "5초 뒤 시작" (숫자를 가장 크게) */
.timer {
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 0.15em;
  font-size: clamp(44px, 7vw, 110px);
  font-weight: 900;
  line-height: 1;
  color: var(--primary);
  white-space: nowrap;
}
.timer-num {
  font-size: min(38vh, 3.4em);
  line-height: 0.9;
  font-variant-numeric: tabular-nums;
}
.timer.small {
  font-size: clamp(32px, 4.6vw, 72px);
}
.timer.small .timer-num {
  font-size: min(22vh, 2.6em);
}
.winner-taps {
  font-size: clamp(20px, 3.4vh, 36px);
  font-weight: 800;
  opacity: 0.9;
}
.qr-wrap {
  margin-top: 8px;
  padding: 20px;
  border-radius: 28px;
  background: #fff;
  box-shadow: var(--shadow);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.qr-wrap img {
  width: min(46vh, 80vw, 420px);
  height: auto;
  display: block;
}
.url {
  font-size: 14px;
  color: var(--ink-sub);
  word-break: break-all;
}

.board {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
}
.row {
  display: grid;
  grid-template-columns: 1fr auto auto;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
  border-radius: 16px;
  background: #fff;
  color: var(--ink);
}
.row.me {
  box-shadow: 0 0 0 3px #fff, 0 0 0 6px var(--ink);
}
.name {
  font-weight: 700;
  font-size: 18px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.count {
  font-weight: 800;
  font-size: 20px;
  color: var(--primary-strong);
  min-width: 1.5ch;
  text-align: right;
}
</style>
