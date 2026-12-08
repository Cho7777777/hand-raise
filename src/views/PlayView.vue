<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AppSlogan from '../components/AppSlogan.vue'
import RaiseDots from '../components/RaiseDots.vue'
import { MAX_TEAM_NAME_LENGTH, remainingOf, type RaiseFailure } from '../core/game'
import { useGame } from '../useGame'

const STORAGE_KEY = 'hand-raise:team-id'

const game = useGame()
const { state, loaded, connected, teams } = game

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

type Phase = 'waiting' | 'open' | 'won' | 'lost' | 'ended'
const phase = computed<Phase>(() => {
  const r = round.value
  if (!r || r.id === 0) return 'waiting'
  if (r.status === 'open') return 'open'
  if (!r.winnerTeamId) return 'ended'
  return r.winnerTeamId === myId.value ? 'won' : 'lost'
})
const winnerName = computed(() => {
  const id = round.value?.winnerTeamId
  return id ? state.value?.teams[id]?.name ?? '' : ''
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
  closed: '아쉬워요, 한발 늦었어요!',
  'stale-round': '다음 문제가 이미 시작됐어요.',
  'no-remaining': '남은 횟수가 없어요.',
}

async function press() {
  if (!myId.value || !round.value || pressing.value || phase.value !== 'open') return
  pressing.value = true
  notice.value = ''
  try {
    const result = await game.raise(myId.value, round.value.id)
    if (result.ok) navigator.vibrate?.([120, 60, 120])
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

const canPress = computed(() => phase.value === 'open' && remaining.value > 0 && !pressing.value)
const buttonLabel = computed(() => {
  if (phase.value === 'open') return remaining.value > 0 ? '손들기!' : '남은 횟수 없음'
  if (phase.value === 'waiting') return '문제를 기다리는 중'
  return '라운드 종료'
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
        <template v-else-if="phase === 'open'">
          <p class="status-title">{{ round?.id }}번 문제 · 지금 손들 수 있어요!</p>
          <p class="muted">가장 먼저 누른 팀이 거수권을 가져가요.</p>
        </template>
        <template v-else-if="phase === 'won'">
          <p class="status-title">🎉 우리 팀이 먼저 손들었어요!</p>
          <p class="muted">답변해 주세요.</p>
        </template>
        <template v-else-if="phase === 'lost'">
          <p class="status-title">먼저 손든 팀: {{ winnerName }}</p>
          <p class="muted">다음 문제를 기다려 주세요.</p>
        </template>
        <template v-else>
          <p class="status-title">이번 문제는 마감됐어요</p>
          <p class="muted">다음 문제를 기다려 주세요.</p>
        </template>
      </section>

      <button class="raise" type="button" :class="{ live: canPress }" :disabled="!canPress" @click="press">
        <span class="hand">✋</span>
        <span class="label">{{ buttonLabel }}</span>
      </button>

      <p v-if="notice" class="notice" role="status">{{ notice }}</p>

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
}
.status.open {
  background: var(--primary-soft);
  box-shadow: inset 0 0 0 2px var(--primary);
}
.status.won {
  background: var(--primary);
  color: #fff;
}
.status.won .muted {
  color: rgba(255, 255, 255, 0.85);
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
