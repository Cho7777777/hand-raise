<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { AdminResult } from '../backend'
import AppSlogan from '../components/AppSlogan.vue'
import {
  answeringEntry,
  clampTapSeconds,
  DEFAULT_TAP_SECONDS,
  MAX_RAISES_LIMIT,
  remainingOf,
  roundTiming,
  TAP_SECONDS_MAX,
  TAP_SECONDS_MIN,
  type EntryStatus,
  type RoundMode,
} from '../core/game'
import { useAutoFinalize } from '../useAutoFinalize'
import { useGame } from '../useGame'

const game = useGame()
const { state, loaded, connected, teams, isDemo, now, adminUnlocked: unlocked } = game
// 터치 대결이 끝나면 바로 집계를 요청합니다.
useAutoFinalize(0, 0)

// 다음 문제 방식. 새로고침해도 유지되도록 이 브라우저에 저장합니다.
const NEXT_KEY = 'hand-raise:admin-next'
function loadNext(): { mode: RoundMode; tapSeconds: number } {
  try {
    const raw = JSON.parse(localStorage.getItem(NEXT_KEY) ?? '{}') as { mode?: unknown; tapSeconds?: unknown }
    return {
      mode: raw.mode === 'tap' ? 'tap' : 'raise',
      tapSeconds: clampTapSeconds(typeof raw.tapSeconds === 'number' ? raw.tapSeconds : DEFAULT_TAP_SECONDS),
    }
  } catch {
    return { mode: 'raise', tapSeconds: DEFAULT_TAP_SECONDS }
  }
}
const saved = loadNext()
const nextMode = ref<RoundMode>(saved.mode)
const nextTapSeconds = ref(saved.tapSeconds)
watch([nextMode, nextTapSeconds], () => {
  try {
    localStorage.setItem(NEXT_KEY, JSON.stringify({ mode: nextMode.value, tapSeconds: nextTapSeconds.value }))
  } catch {
    /* 저장이 안 되면 기본값으로 시작합니다. */
  }
})
function changeTapSeconds(next: number) {
  nextTapSeconds.value = clampTapSeconds(next)
}

const pinInput = ref('')
const pinError = ref('')
const checking = ref(true)
const actionError = ref('')

// 새로고침해도 같은 탭이면 저장된 PIN 을 서버에 다시 확인해 복구합니다.
onMounted(async () => {
  try {
    await game.restoreAdmin()
  } finally {
    checking.value = false
  }
})

async function unlock() {
  if (!pinInput.value.trim() || checking.value) return
  checking.value = true
  pinError.value = ''
  try {
    const result = await game.unlockAdmin(pinInput.value.trim())
    if (!result.ok) {
      pinError.value =
        result.reason === 'locked'
          ? '시도 횟수를 초과했어요. 1분 뒤에 다시 입력해 주세요.'
          : result.reason === 'bad-pin'
            ? 'PIN이 올바르지 않아요.'
            : '연결이 불안정해요. 잠시 후 다시 시도해 주세요.'
      pinInput.value = ''
    }
  } finally {
    checking.value = false
  }
}

/** 관리자 동작 실행. 서버가 거부하면(PIN 변경·잠금) 자동으로 잠금 화면으로 돌아갑니다. */
async function run(action: Promise<AdminResult>) {
  actionError.value = ''
  const result = await action
  if (result.ok) return
  if (result.reason === 'error') actionError.value = '요청에 실패했어요. 연결을 확인하고 다시 눌러 주세요.'
  else pinError.value = 'PIN 확인이 필요해요. 다시 입력해 주세요.'
}

const round = computed(() => state.value?.round ?? null)
const isOpen = computed(() => round.value?.status === 'open')
const isTap = computed(() => round.value?.mode === 'tap')
const timing = computed(() => (round.value ? roundTiming(round.value, now.value) : 'closed'))
const countdownLeft = computed(() =>
  round.value?.startsAt ? Math.max(1, Math.ceil((round.value.startsAt - now.value) / 1000)) : 0,
)
const tapLeft = computed(() =>
  round.value?.endsAt ? Math.max(0, Math.ceil((round.value.endsAt - now.value) / 1000)) : 0,
)
const stateLabel = computed(() => {
  const r = round.value
  if (!r?.id) return '대기 중'
  if (!isOpen.value) return `${r.id}번 문제 종료`
  const kind = isTap.value ? '터치 대결' : '거수'
  switch (timing.value) {
    case 'countdown':
      return `${r.id}번 ${kind} · ${countdownLeft.value}초 뒤 시작`
    case 'running':
      return isTap.value ? `${r.id}번 터치 대결 · ${tapLeft.value}초 남음` : `${r.id}번 문제 진행 중`
    case 'tallying':
      return `${r.id}번 터치 대결 · 집계 중`
    default:
      return `${r.id}번 ${kind} 진행 중`
  }
})
const nameOf = (teamId: string) => state.value?.teams[teamId]?.name ?? ''
const answering = computed(() => (state.value ? answeringEntry(state.value) : null))
const answeringName = computed(() => (answering.value ? nameOf(answering.value.teamId) : ''))
const correctEntry = computed(() => state.value?.entries.find((e) => e.status === 'correct') ?? null)

const ENTRY_LABEL: Record<EntryStatus, string> = {
  answering: '답변 중',
  queued: '대기',
  wrong: '오답',
  correct: '정답',
  skipped: '건너뜀',
}
/** 손든 순서 목록. 차감이 일어난 건(답변 중·오답·정답)만 횟수를 복구할 수 있습니다. */
const order = computed(() => {
  let wait = 0
  return (state.value?.entries ?? []).map((e, index) => {
    if (e.status === 'queued') wait += 1
    return {
      teamId: e.teamId,
      name: nameOf(e.teamId),
      status: e.status,
      index: index + 1,
      label:
        (e.status === 'queued' ? `${wait}번째 대기` : ENTRY_LABEL[e.status]) +
        (e.taps !== null ? ` · ${e.taps}회` : ''),
      canRefund: e.status === 'answering' || e.status === 'wrong' || e.status === 'correct',
      refunded: e.refunded,
    }
  })
})
const rows = computed(() =>
  teams.value
    .map((t) => ({ ...t, remaining: state.value ? remainingOf(state.value, t.id) : 0 }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ko')),
)

const maxInput = ref<number | null>(null)
const maxValue = computed(() => state.value?.maxRaises ?? 0)

function changeMax(next: number) {
  if (next < 0 || next > MAX_RAISES_LIMIT) return
  void run(game.setMaxRaises(next))
}
function applyMaxInput() {
  if (maxInput.value !== null && Number.isFinite(maxInput.value)) changeMax(maxInput.value)
  maxInput.value = null
}

/** 진행 중인 줄이 있는 상태에서 다음 문제를 열면 줄이 지워지므로 실수로 누르지 않도록 한 번 확인합니다. */
function openNext() {
  const inProgress = isOpen.value && order.value.length > 0
  if (inProgress && !confirm('진행 중인 문제가 있어요. 지금의 답변 순서가 지워지고 다음 문제가 시작돼요. 계속할까요?')) return
  void run(game.openRound({ mode: nextMode.value, tapSeconds: nextTapSeconds.value }))
}

/** 잘못 눌렀거나 시작 전에 눌린 경우: 차감된 횟수를 되돌리고 이번 문제를 다시 시작합니다. */
function restart() {
  if (!confirm('이번 문제를 다시 시작할까요? 손든 순서가 지워지고, 이번 문제에서 차감된 횟수가 모두 되돌려져요.')) return
  void run(game.restartRound())
}

function confirmThen(message: string, action: () => Promise<AdminResult>) {
  if (confirm(message)) void run(action())
}
</script>

<template>
  <main class="page">
    <header class="top">
      <AppSlogan />
      <span class="badge">관리자</span>
    </header>

    <p v-if="isDemo" class="demo">로컬 데모 모드 — 같은 브라우저의 탭끼리만 동기화됩니다.</p>

    <!-- PIN -->
    <section v-if="!unlocked" class="card pin">
      <h1>관리자 PIN</h1>
      <form @submit.prevent="unlock">
        <input
          v-model="pinInput"
          class="input"
          type="password"
          inputmode="numeric"
          autocomplete="off"
          placeholder="PIN 입력"
        />
        <p v-if="pinError" class="error">{{ pinError }}</p>
        <button class="btn" type="submit" :disabled="!pinInput || checking">확인</button>
      </form>
    </section>

    <template v-else-if="loaded">
      <p v-if="!connected" class="error center">서버와 연결 중… 변경 사항이 늦게 반영될 수 있어요.</p>
      <p v-if="actionError" class="error center" role="alert">{{ actionError }}</p>

      <!-- 진행 -->
      <section class="card">
        <div class="head">
          <h2>진행</h2>
          <span class="state" :class="{ live: isOpen }">{{ stateLabel }}</span>
        </div>

        <!-- 답변 중인 팀과 정답·오답 처리 -->
        <div v-if="isOpen && answering" class="now">
          <span class="muted">지금 답변할 팀</span>
          <strong>{{ answeringName }}</strong>
          <div class="actions">
            <button class="btn" type="button" @click="run(game.markCorrect())">정답 · 라운드 종료</button>
            <button class="btn danger" type="button" @click="run(game.markWrong())">오답 · 다음 팀</button>
          </div>
        </div>
        <p v-else-if="isOpen && timing === 'countdown'" class="muted waiting">
          카운트다운 중이에요. {{ countdownLeft }}초 뒤에 {{ isTap ? '연타' : '거수' }}가 시작돼요.
        </p>
        <p v-else-if="isOpen && isTap && timing === 'running'" class="muted waiting">
          팀원들이 연타하는 중이에요. {{ tapLeft }}초 남았어요.
        </p>
        <p v-else-if="isOpen && isTap && timing === 'tallying'" class="muted waiting">집계 중… 잠시만요.</p>
        <p v-else-if="isOpen && isTap" class="muted waiting">
          아무 팀도 순서에 들지 못했어요. 다시 시작하거나 다음 문제를 열어 주세요.
        </p>
        <p v-else-if="isOpen" class="muted waiting">
          아직 손든 팀이 없어요. 오답으로 모두 넘어간 경우에도 다시 손들 수 있어요.
        </p>
        <p v-else-if="correctEntry" class="muted waiting">정답 팀: {{ nameOf(correctEntry.teamId) }}</p>

        <ol v-if="order.length" class="order">
          <li v-for="o in order" :key="o.teamId" :class="o.status">
            <span class="no">{{ o.index }}</span>
            <span class="name">{{ o.name }}</span>
            <span class="tag">{{ o.label }}</span>
            <button
              v-if="o.canRefund"
              class="btn ghost small"
              type="button"
              :disabled="o.refunded"
              @click="run(game.refundTeam(o.teamId))"
            >
              {{ o.refunded ? '복구됨' : '횟수 복구' }}
            </button>
          </li>
        </ol>

        <div class="next-mode">
          <span class="muted">다음 문제 방식</span>
          <div class="segment" role="radiogroup" aria-label="다음 문제 방식">
            <button
              type="button"
              role="radio"
              :aria-checked="nextMode === 'raise'"
              :class="{ on: nextMode === 'raise' }"
              @click="nextMode = 'raise'"
            >
              ✋ 거수
            </button>
            <button
              type="button"
              role="radio"
              :aria-checked="nextMode === 'tap'"
              :class="{ on: nextMode === 'tap' }"
              @click="nextMode = 'tap'"
            >
              👆 터치 대결
            </button>
          </div>
          <div v-if="nextMode === 'tap'" class="seconds">
            <span class="muted">터치 시간</span>
            <button
              class="step"
              type="button"
              :disabled="nextTapSeconds <= TAP_SECONDS_MIN"
              aria-label="터치 시간 1초 줄이기"
              @click="changeTapSeconds(nextTapSeconds - 1)"
            >
              −
            </button>
            <strong>{{ nextTapSeconds }}초</strong>
            <button
              class="step"
              type="button"
              :disabled="nextTapSeconds >= TAP_SECONDS_MAX"
              aria-label="터치 시간 1초 늘리기"
              @click="changeTapSeconds(nextTapSeconds + 1)"
            >
              +
            </button>
          </div>
        </div>

        <div class="actions">
          <button class="btn" type="button" @click="openNext()">
            {{ (round?.id ?? 0) + 1 }}번 문제 열기
          </button>
          <button class="btn ghost" type="button" :disabled="!isOpen" @click="run(game.closeRound())">
            마감
          </button>
          <button class="btn ghost" type="button" :disabled="!round?.id" @click="restart()">
            다시 시작
          </button>
        </div>
        <p class="muted">
          문제를 열면 3초 카운트다운 뒤에 시작돼요. 거수는 누른 순서, 터치 대결은 팀 합계 터치 수 순서로 줄이 만들어지고,
          첫 팀부터 답변해요. 정답이면 종료, 오답이면 다음 팀으로 넘어가요.
        </p>
      </section>

      <!-- 횟수 -->
      <section class="card">
        <h2>팀당 거수 횟수</h2>
        <div class="stepper">
          <button class="btn ghost" type="button" :disabled="maxValue <= 0" @click="changeMax(maxValue - 1)">
            −
          </button>
          <input
            class="input num"
            type="number"
            inputmode="numeric"
            min="0"
            :max="MAX_RAISES_LIMIT"
            :value="maxInput ?? maxValue"
            @input="maxInput = ($event.target as HTMLInputElement).valueAsNumber"
            @change="applyMaxInput"
          />
          <button
            class="btn ghost"
            type="button"
            :disabled="maxValue >= MAX_RAISES_LIMIT"
            @click="changeMax(maxValue + 1)"
          >
            +
          </button>
        </div>
        <p class="muted">바꾸면 남은 횟수만 다시 계산돼요. 이미 쓴 횟수는 그대로 유지됩니다.</p>
      </section>

      <!-- 팀 -->
      <section class="card">
        <div class="head">
          <h2>팀 현황</h2>
          <span class="muted">{{ rows.length }}팀</span>
        </div>
        <p v-if="!rows.length" class="muted">아직 입장한 팀이 없어요.</p>
        <ul v-else class="teams">
          <li v-for="t in rows" :key="t.id" :class="{ won: t.id === answering?.teamId }">
            <span class="name">{{ t.name }}</span>
            <span class="muted">사용 {{ t.used }}</span>
            <span class="adjust">
              <button
                class="step"
                type="button"
                :disabled="t.remaining <= 0"
                :aria-label="`${t.name} 남은 횟수 1 줄이기`"
                @click="run(game.adjustTeam(t.id, -1))"
              >
                −
              </button>
              <strong class="left">남음 {{ t.remaining }}</strong>
              <button
                class="step"
                type="button"
                :disabled="t.remaining >= maxValue"
                :aria-label="`${t.name} 남은 횟수 1 늘리기`"
                @click="run(game.adjustTeam(t.id, 1))"
              >
                +
              </button>
            </span>
            <button
              class="x"
              type="button"
              :aria-label="`${t.name} 삭제`"
              @click="confirmThen(`'${t.name}' 팀을 삭제할까요?`, () => game.removeTeam(t.id))"
            >
              ✕
            </button>
          </li>
        </ul>
      </section>

      <!-- 바로가기·초기화 -->
      <section class="card">
        <h2>도구</h2>
        <div class="actions">
          <a class="btn ghost link" href="#/screen" target="_blank" rel="noopener">대형 화면 열기</a>
          <a class="btn ghost link" href="#/" target="_blank" rel="noopener">참가자 화면</a>
        </div>
        <div class="actions">
          <button
            class="btn danger"
            type="button"
            @click="confirmThen('모든 팀의 사용 횟수와 라운드를 처음으로 되돌릴까요?', () => game.resetUsage())"
          >
            횟수 초기화
          </button>
          <button
            class="btn danger"
            type="button"
            @click="confirmThen('팀 목록까지 모두 지우고 처음부터 시작할까요?', () => game.resetAll())"
          >
            전체 초기화
          </button>
        </div>
      </section>
    </template>

    <section v-else class="card center">
      <p class="muted">불러오는 중…</p>
    </section>
  </main>
</template>

<style scoped>
.top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 4px 0;
}
.badge {
  font-size: 12px;
  font-weight: 700;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--primary);
  color: #fff;
}
.demo {
  font-size: 13px;
  padding: 10px 14px;
  border-radius: 12px;
  background: #fff4d6;
  color: #8a5a00;
}
.error {
  color: var(--danger);
  font-weight: 600;
  font-size: 14px;
}
.center {
  text-align: center;
}

.pin {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.pin form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.card {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
h1 {
  font-size: 22px;
}
h2 {
  font-size: 17px;
}
.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.state {
  font-size: 13px;
  font-weight: 700;
  padding: 5px 12px;
  border-radius: 999px;
  background: var(--primary-faint);
  color: var(--ink-sub);
}
.state.live {
  background: var(--primary);
  color: #fff;
}

.now {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: 14px;
  background: var(--primary-faint);
  box-shadow: inset 0 0 0 2px var(--primary);
}
.now .actions .btn {
  padding: 0 8px;
  font-size: 14px;
  white-space: nowrap;
}
.now strong {
  font-size: 24px;
  color: var(--primary-strong);
  overflow-wrap: anywhere;
}
.waiting {
  padding: 4px 2px;
}

.order {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.order li {
  display: grid;
  grid-template-columns: 24px 1fr auto auto;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 12px;
  background: var(--primary-faint);
}
.order li.answering {
  background: var(--primary-soft);
}
.order li.wrong,
.order li.skipped {
  opacity: 0.6;
}
.order .no {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--primary);
  color: #fff;
  font-size: 13px;
  font-weight: 700;
  display: grid;
  place-items: center;
}
.order .tag {
  font-size: 13px;
  font-weight: 700;
  color: var(--primary-strong);
}
.order li.wrong .tag {
  color: var(--danger);
}
.order li.queued .tag {
  color: var(--warn);
}
.order li.correct .tag {
  color: var(--success);
}
.order li.skipped .tag {
  color: var(--ink-sub);
}

.actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.actions .btn:first-child:last-child {
  grid-column: 1 / -1;
}
.link {
  display: flex;
  align-items: center;
  justify-content: center;
  text-decoration: none;
  text-align: center;
}

.stepper {
  display: grid;
  grid-template-columns: 64px 1fr 64px;
  gap: 10px;
}
.stepper .btn {
  font-size: 26px;
  padding: 0;
}
.num {
  text-align: center;
  font-size: 24px;
  font-weight: 800;
  color: var(--primary-strong);
}

.teams {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.teams li {
  display: grid;
  grid-template-columns: 1fr auto auto 32px;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--primary-faint);
}
.teams li.won {
  box-shadow: inset 0 0 0 2px var(--primary);
}
.name {
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.next-mode {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 4px;
}
.segment {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  background: var(--primary-faint);
}
.segment button {
  height: 40px;
  border-radius: 9px;
  background: transparent;
  color: var(--ink-sub);
  font-weight: 700;
}
.segment button.on {
  background: #fff;
  color: var(--primary-strong);
  box-shadow: 0 1px 4px rgba(20, 20, 43, 0.12);
}
.seconds {
  display: flex;
  align-items: center;
  gap: 8px;
}
.seconds .step {
  background: var(--primary-faint);
}
.seconds strong {
  min-width: 40px;
  text-align: center;
}
.adjust {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.step {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: #fff;
  color: var(--primary-strong);
  font-weight: 800;
  line-height: 1;
}
.step:disabled {
  opacity: 0.35;
}
.left {
  color: var(--primary-strong);
}
.x {
  width: 32px;
  height: 32px;
  border-radius: 8px;
  background: transparent;
  color: var(--ink-sub);
}
.x:hover {
  background: #fdebec;
  color: var(--danger);
}
</style>
