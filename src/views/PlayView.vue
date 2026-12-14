<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import AppSlogan from '../components/AppSlogan.vue'
import RaiseDots from '../components/RaiseDots.vue'
import {
  answeringEntry,
  entryOf,
  MAX_TEAM_NAME_LENGTH,
  queuePosition,
  remainingOf,
  roundTiming,
  TAP_RATE_PER_SEC,
  type EntryStatus,
  type RaiseFailure,
} from '../core/game'
import { useAutoFinalize } from '../useAutoFinalize'
import { useGame } from '../useGame'

const STORAGE_KEY = 'hand-raise:team-id'

const game = useGame()
const { state, loaded, connected, teams, now } = game
// 관리자·대형 화면이 먼저 집계를 요청하므로 참가자 폰은 1~3초 늦게, 아직 안 됐을 때만 요청합니다.
useAutoFinalize(1000, 2000)

function loadSaved(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}
function save(id: string | null) {
  try {
    if (id) localStorage.setItem(STORAGE_KEY, id)
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    /* 사생활 보호 모드 등에서는 새로고침 시 다시 입력하면 됩니다. */
  }
}

const myId = ref<string | null>(loadSaved())

// 관리자가 팀을 삭제하거나 초기화했다면 다시 팀 이름을 입력하게 합니다.
watch([state, loaded], () => {
  if (loaded.value && myId.value && !state.value?.teams[myId.value]) {
    myId.value = null
    save(null)
  }
})

const myTeam = computed(() => (myId.value ? state.value?.teams[myId.value] ?? null : null))
const remaining = computed(() => (state.value && myId.value ? remainingOf(state.value, myId.value) : 0))
const round = computed(() => state.value?.round ?? null)
const isTap = computed(() => round.value?.mode === 'tap')
const timing = computed(() => (round.value ? roundTiming(round.value, now.value) : 'closed'))
/** 카운트다운 남은 초 (3, 2, 1) */
const countdownLeft = computed(() =>
  round.value?.startsAt ? Math.max(1, Math.ceil((round.value.startsAt - now.value) / 1000)) : 0,
)
/** 터치 대결 남은 초 */
const tapLeft = computed(() =>
  round.value?.endsAt ? Math.max(0, Math.ceil((round.value.endsAt - now.value) / 1000)) : 0,
)

const myEntry = computed(() => (state.value && myId.value ? entryOf(state.value, myId.value) : null))
const current = computed(() => (state.value ? answeringEntry(state.value) : null))
const nameOf = (teamId: string) => state.value?.teams[teamId]?.name ?? ''
const currentName = computed(() => (current.value ? nameOf(current.value.teamId) : ''))
const myPosition = computed(() => (state.value && myId.value ? queuePosition(state.value, myId.value) : null))
const queuedCount = computed(() => state.value?.entries.filter((e) => e.status === 'queued').length ?? 0)
const correctEntry = computed(() => state.value?.entries.find((e) => e.status === 'correct') ?? null)

type Phase =
  | 'waiting' // 아직 문제가 열리지 않음
  | 'countdown' // 문제가 열렸고 시작 전 카운트다운
  | 'tapping' // 터치 대결 진행 중
  | 'tallying' // 터치 대결 끝, 집계 중
  | 'missed' // 터치 대결 결과 순서에 들지 못함 (0회)
  | 'open' // 열림, 내가 아직 안 손듦
  | 'answering' // 내가 답변 중
  | 'queued' // 내가 대기 중
  | 'wrong' // 내가 오답 처리됨
  | 'skipped' // 대기하다 횟수가 없어 건너뜀
  | 'correct' // 내 팀이 정답
  | 'ended' // 마감 (내 팀은 정답이 아님)
const phase = computed<Phase>(() => {
  const r = round.value
  if (!r || r.id === 0) return 'waiting'
  const mine = myEntry.value?.status
  if (mine === 'correct') return 'correct'
  if (r.status === 'closed') return 'ended'
  if (timing.value === 'countdown') return 'countdown'
  if (isTap.value && timing.value === 'running') return 'tapping'
  if (isTap.value && timing.value === 'tallying') return 'tallying'
  if (mine === 'answering') return 'answering'
  if (mine === 'queued') return 'queued'
  if (mine === 'wrong') return 'wrong'
  if (mine === 'skipped') return 'skipped'
  if (isTap.value) return 'missed'
  return 'open'
})

const ENTRY_LABEL: Record<EntryStatus, string> = {
  answering: '답변 중',
  queued: '대기',
  wrong: '오답',
  correct: '정답',
  skipped: '건너뜀',
}
/** 손든 순서 목록 (위에서부터 손든 순서). */
const order = computed(() => {
  let wait = 0
  return (state.value?.entries ?? []).map((e, index) => {
    if (e.status === 'queued') wait += 1
    return {
      teamId: e.teamId,
      name: nameOf(e.teamId),
      status: e.status,
      index: index + 1,
      label: e.status === 'queued' ? `${wait}번째 대기` : ENTRY_LABEL[e.status],
      taps: e.taps,
      mine: e.teamId === myId.value,
    }
  })
})

// ---- 팀 입력 ----
const nameInput = ref('')
const joining = ref(false)
const joinError = ref('')

const JOIN_ERROR_TEXT = {
  'empty-name': '팀 이름을 입력해 주세요.',
  'too-many-teams': '팀이 너무 많아요. 이미 만들어진 팀에서 골라 주세요.',
  error: '연결이 불안정해요. 잠시 후 다시 시도해 주세요.',
} as const

async function join(name: string) {
  const trimmed = name.trim()
  if (!trimmed || joining.value) return
  joining.value = true
  joinError.value = ''
  try {
    const result = await game.join(trimmed)
    if (result.ok) {
      myId.value = result.teamId
      save(result.teamId)
    } else {
      joinError.value = JOIN_ERROR_TEXT[result.reason]
    }
  } finally {
    joining.value = false
  }
}

function leave() {
  if (!confirm('팀을 바꿀까요?')) return
  myId.value = null
  save(null)
}

// ---- 거수 ----
const pressing = ref(false)
const notice = ref('')

const FAIL_TEXT: Record<RaiseFailure, string> = {
  'no-game': '아직 게임이 준비되지 않았어요.',
  'no-team': '팀 정보를 찾을 수 없어요. 다시 입장해 주세요.',
  closed: '이미 마감된 문제예요.',
  'stale-round': '다음 문제가 이미 시작됐어요.',
  'already-raised': '이미 손들었어요.',
  'no-remaining': '남은 횟수가 없어요.',
  'not-started': '아직 시작 전이에요. 카운트다운이 끝나면 눌러 주세요.',
  'tap-mode': '이번 문제는 터치 대결이에요.',
}

async function press() {
  if (!myId.value || !round.value || pressing.value || !canPress.value) return
  pressing.value = true
  notice.value = ''
  try {
    const result = await game.raise(myId.value, round.value.id)
    if (result.ok) navigator.vibrate?.(result.answering ? [120, 60, 120] : 80)
    else notice.value = FAIL_TEXT[result.reason]
  } catch {
    notice.value = '연결이 불안정해요. 잠시 후 다시 눌러 주세요.'
  } finally {
    pressing.value = false
  }
}

// 새 라운드가 시작되면 이전 안내 문구를 지웁니다.
watch(
  () => round.value?.id,
  () => {
    notice.value = ''
  },
)

// ---- 터치 대결 ----
// 터치는 폰에서 세고, 서버에는 끝날 때 한 번만 보냅니다. (모든 폰이 동시에 보내지 않도록 0~1초 흩뜨림)
// 네트워크 오류면 0.4초 간격으로 두 번 더 보냅니다. 서버는 종료 후 3초까지 받아 줍니다.
// 1인당 초당 10회까지만 셉니다. (서버도 같은 한도로 자릅니다)
const myTaps = ref(0)
const rateLimited = ref(false)
let recentTaps: number[] = []
let sentTaps = 0
let sendTimer: ReturnType<typeof setTimeout> | undefined
let rateTimer: ReturnType<typeof setTimeout> | undefined

const canTap = computed(() => phase.value === 'tapping' && remaining.value > 0)

function tap() {
  if (!canTap.value) return
  const t = performance.now()
  recentTaps = recentTaps.filter((x) => t - x < 1000)
  if (recentTaps.length >= TAP_RATE_PER_SEC) {
    rateLimited.value = true
    clearTimeout(rateTimer)
    rateTimer = setTimeout(() => (rateLimited.value = false), 600)
    return
  }
  recentTaps.push(t)
  myTaps.value += 1
}

async function sendTaps(attempt = 1) {
  if (!myId.value || !round.value || myTaps.value <= sentTaps) return
  const count = myTaps.value
  const delivered = await game.submitTaps(myId.value, round.value.id, count)
  if (delivered) {
    sentTaps = Math.max(sentTaps, count)
    return
  }
  if (attempt < 3) sendTimer = setTimeout(() => void sendTaps(attempt + 1), 400)
}

function stopSending() {
  clearTimeout(sendTimer)
  sendTimer = undefined
}

// 새 문제·다시 시작이면 터치 수를 0 으로.
watch(
  () => `${round.value?.id}:${round.value?.startsAt}`,
  () => {
    myTaps.value = 0
    sentTaps = 0
    recentTaps = []
    stopSending()
  },
)

watch(phase, (next, prev) => {
  if (prev === 'tapping' && next !== 'tapping') {
    stopSending()
    sendTimer = setTimeout(() => void sendTaps(), Math.random() * 1000)
  }
})

onBeforeUnmount(() => {
  stopSending()
  void sendTaps() // 화면을 벗어나도 지금까지의 값은 보냅니다.
  clearTimeout(rateTimer)
})

const canPress = computed(() => phase.value === 'open' && remaining.value > 0 && !pressing.value)
const buttonLabel = computed(() => {
  switch (phase.value) {
    case 'open':
      if (remaining.value <= 0) return '남은 횟수 없음'
      return current.value ? '손들고 순서 기다리기' : '손들기!'
    case 'waiting':
      return '문제를 기다리는 중'
    case 'countdown':
      return `${countdownLeft.value}초 뒤 시작`
    case 'answering':
    case 'queued':
    case 'wrong':
    case 'skipped':
      return isTap.value ? '터치 대결 끝' : '이미 손들었어요'
    case 'missed':
      return '터치 대결 끝'
    default:
      return '라운드 종료'
  }
})
</script>

<template>
  <main class="page">
    <header class="top">
      <AppSlogan />
      <span v-if="!connected" class="offline">연결 중…</span>
    </header>

    <!-- 로딩 -->
    <section v-if="!loaded" class="card center">
      <p class="muted">불러오는 중…</p>
    </section>

    <!-- 팀 입력 -->
    <section v-else-if="!myTeam" class="card join">
      <h1>우리 팀 이름을 입력하세요</h1>
      <p class="muted">같은 테이블은 모두 같은 이름으로 입장해 주세요.</p>
      <form @submit.prevent="join(nameInput)">
        <input
          v-model="nameInput"
          class="input"
          type="text"
          :maxlength="MAX_TEAM_NAME_LENGTH"
          placeholder="예) 1번 테이블"
          autocomplete="off"
          enterkeyhint="go"
        />
        <button class="btn" type="submit" :disabled="!nameInput.trim() || joining">입장하기</button>
      </form>
      <p v-if="joinError" class="notice" role="alert">{{ joinError }}</p>

      <div v-if="teams.length" class="existing">
        <p class="muted">이미 만들어진 팀 (눌러서 합류)</p>
        <div class="chips">
          <button v-for="t in teams" :key="t.id" class="chip" type="button" @click="join(t.name)">
            {{ t.name }}
          </button>
        </div>
      </div>
    </section>

    <!-- 거수 화면 -->
    <template v-else>
      <section class="card team">
        <div>
          <p class="muted">우리 팀</p>
          <h1 class="team-name">{{ myTeam.name }}</h1>
        </div>
        <button class="link" type="button" @click="leave">팀 변경</button>
      </section>

      <section class="card status" :class="phase">
        <template v-if="phase === 'waiting'">
          <p class="status-title">잠시만 기다려 주세요</p>
          <p class="muted">사회자가 문제를 열면 버튼이 활성화돼요.</p>
        </template>
        <template v-else-if="phase === 'countdown'">
          <p class="status-title">{{ round?.id }}번 문제 · {{ isTap ? '터치 대결' : '거수' }} 준비!</p>
          <p class="countdown" aria-live="assertive">{{ countdownLeft }}</p>
        </template>
        <template v-else-if="phase === 'tapping'">
          <p class="status-title">
            {{ remaining > 0 ? '화면을 마구 눌러 주세요!' : '남은 횟수가 없어 이번에는 쉬어요' }}
          </p>
          <p class="muted">남은 시간 {{ tapLeft }}초 · 팀 합계가 많은 순서로 답변해요.</p>
        </template>
        <template v-else-if="phase === 'tallying'">
          <p class="status-title">집계 중…</p>
          <p class="muted">팀별 터치 수를 모으고 있어요. 잠시만요.</p>
        </template>
        <template v-else-if="phase === 'missed'">
          <p class="status-title">이번 문제는 순서에 들지 못했어요</p>
          <p class="muted">{{ currentName ? `답변 중: ${currentName}` : '다음 문제를 기다려 주세요.' }}</p>
        </template>
        <template v-else-if="phase === 'open'">
          <template v-if="current">
            <p class="status-title">답변 중: {{ currentName }}</p>
            <p class="muted">지금 손들면 {{ queuedCount + 1 }}번째로 대기해요. 앞 팀이 틀리면 차례가 와요.</p>
          </template>
          <template v-else>
            <p class="status-title">{{ round?.id }}번 문제 · 지금 손들 수 있어요!</p>
            <p class="muted">가장 먼저 누른 팀부터 답변하고, 그다음은 누른 순서대로예요.</p>
          </template>
        </template>
        <template v-else-if="phase === 'answering'">
          <p class="status-title">🎉 우리 팀이 답변할 차례예요!</p>
          <p class="muted">답변해 주세요.</p>
        </template>
        <template v-else-if="phase === 'queued'">
          <p class="status-title">우리 팀은 {{ myPosition }}번째로 대기 중이에요</p>
          <p class="muted">{{ currentName ? '앞 팀이 틀리면 차례가 와요.' : '곧 차례가 와요.' }}</p>
        </template>
        <template v-else-if="phase === 'wrong'">
          <p class="status-title">아쉽게도 오답이에요</p>
          <p class="muted">다음 문제에 도전해 주세요.</p>
        </template>
        <template v-else-if="phase === 'skipped'">
          <p class="status-title">남은 횟수가 없어 순서를 건너뛰었어요</p>
          <p class="muted">다음 문제를 기다려 주세요.</p>
        </template>
        <template v-else-if="phase === 'correct'">
          <p class="status-title">🎉 정답이에요!</p>
          <p class="muted">다음 문제를 기다려 주세요.</p>
        </template>
        <template v-else>
          <p class="status-title">
            {{ correctEntry ? `정답 팀: ${nameOf(correctEntry.teamId)}` : '이번 문제는 마감됐어요' }}
          </p>
          <p class="muted">다음 문제를 기다려 주세요.</p>
        </template>
      </section>

      <button
        v-if="isTap && (phase === 'tapping' || phase === 'tallying' || phase === 'countdown')"
        class="raise tap"
        type="button"
        :class="{ live: canTap }"
        :disabled="!canTap"
        @pointerdown.prevent="tap"
      >
        <span class="hand">👆</span>
        <span class="tap-count">{{ myTaps }}</span>
        <span class="label">
          {{ phase === 'countdown' ? `${countdownLeft}초 뒤 시작` : phase === 'tallying' ? '끝!' : rateLimited ? `초당 ${TAP_RATE_PER_SEC}회까지만 세어요` : '연타!' }}
        </span>
      </button>
      <button v-else class="raise" type="button" :class="{ live: canPress }" :disabled="!canPress" @click="press">
        <span class="hand">✋</span>
        <span class="label">{{ buttonLabel }}</span>
      </button>

      <p v-if="notice" class="notice" role="status">{{ notice }}</p>

      <section v-if="order.length" class="card order">
        <h2>답변 순서</h2>
        <ol>
          <li v-for="o in order" :key="o.teamId" :class="[o.status, { mine: o.mine }]">
            <span class="no">{{ o.index }}</span>
            <span class="name">{{ o.name }}<small v-if="o.mine"> (우리 팀)</small></span>
            <span class="tag">{{ o.label }}<template v-if="o.taps !== null"> · {{ o.taps }}회</template></span>
          </li>
        </ol>
      </section>

      <section class="card remain">
        <div class="remain-head">
          <span>남은 횟수</span>
          <strong>{{ remaining }} / {{ state?.maxRaises }}</strong>
        </div>
        <RaiseDots :remaining="remaining" :max="state?.maxRaises ?? 0" />
      </section>
    </template>
  </main>
</template>

<style scoped>
.top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 4px 0;
}
.offline {
  font-size: 12px;
  color: var(--danger);
  background: #fdebec;
  padding: 4px 10px;
  border-radius: 999px;
}
.center {
  text-align: center;
  padding: 48px 20px;
}

.join {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.join h1 {
  font-size: 22px;
  line-height: 1.3;
}
.join form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 4px;
}
.existing {
  margin-top: 8px;
  padding-top: 16px;
  border-top: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.chip {
  height: 38px;
  padding: 0 16px;
  border-radius: 999px;
  background: var(--primary-soft);
  color: var(--primary-strong);
  font-weight: 600;
}
.chip:active {
  background: #dfe1fd;
}

.team {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.team-name {
  font-size: 26px;
  line-height: 1.2;
  word-break: keep-all;
}
.link {
  background: none;
  color: var(--ink-sub);
  text-decoration: underline;
  font-size: 14px;
  padding: 8px;
}

.status {
  display: flex;
  flex-direction: column;
  gap: 4px;
  text-align: center;
  padding: 16px 20px;
}
.status-title {
  font-size: 18px;
  font-weight: 700;
  word-break: keep-all;
}
.status.open,
.status.queued {
  background: var(--primary-soft);
  box-shadow: inset 0 0 0 2px var(--primary);
}
.status.answering,
.status.correct {
  background: var(--primary);
  color: #fff;
}
.status.answering .muted,
.status.correct .muted {
  color: rgba(255, 255, 255, 0.85);
}
.status.wrong {
  background: #fdebec;
}

.raise {
  width: 100%;
  min-height: 220px;
  border-radius: 28px;
  background: #d6d7ea;
  color: #fff;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  transition: transform 0.08s, background 0.2s;
  touch-action: manipulation;
  user-select: none;
}
.raise .hand {
  font-size: 72px;
  line-height: 1;
  filter: grayscale(1);
  opacity: 0.7;
}
.raise .label {
  font-size: 22px;
  font-weight: 800;
}
.raise.live {
  background: var(--primary);
  box-shadow: 0 14px 36px rgba(94, 99, 248, 0.45);
  animation: pulse 1.4s ease-in-out infinite;
}
.raise.live .hand {
  filter: none;
  opacity: 1;
}
.raise.live:active {
  transform: scale(0.96);
  background: var(--primary-strong);
}
.raise.tap {
  min-height: 300px;
  -webkit-tap-highlight-color: transparent;
  -webkit-touch-callout: none;
}
.raise.tap.live {
  animation: none;
}
.tap-count {
  font-size: 56px;
  font-weight: 900;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
.countdown {
  font-size: 72px;
  font-weight: 900;
  line-height: 1.1;
  color: var(--primary);
  font-variant-numeric: tabular-nums;
}
.status.countdown,
.status.tapping {
  background: var(--primary-soft);
}

@keyframes pulse {
  50% {
    box-shadow: 0 14px 44px rgba(94, 99, 248, 0.7);
  }
}

.notice {
  text-align: center;
  font-weight: 700;
  color: var(--danger);
}

.order {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.order h2 {
  font-size: 17px;
}
.order ol {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.order li {
  display: grid;
  grid-template-columns: 28px 1fr auto;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--primary-faint);
}
.order li.answering {
  background: var(--primary-soft);
  box-shadow: inset 0 0 0 2px var(--primary);
}
.order li.wrong,
.order li.skipped {
  opacity: 0.55;
}
.order li.mine .name {
  font-weight: 800;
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
.order .name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
.order small {
  color: var(--ink-sub);
  font-weight: 500;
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

.remain {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.remain-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
}
.remain-head strong {
  font-size: 20px;
  color: var(--primary-strong);
}
</style>
