<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { AdminResult } from '../backend'
import AppSlogan from '../components/AppSlogan.vue'
import { MAX_RAISES_LIMIT, remainingOf } from '../core/game'
import { useGame } from '../useGame'

const game = useGame()
const { state, loaded, connected, teams, isDemo, adminUnlocked: unlocked } = game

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
const winner = computed(() => {
  const id = round.value?.winnerTeamId
  return id ? state.value?.teams[id] ?? null : null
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
          <span class="state" :class="{ live: isOpen }">
            {{ isOpen ? `${round?.id}번 문제 진행 중` : round?.id ? `${round.id}번 문제 종료` : '대기 중' }}
          </span>
        </div>

        <div v-if="winner" class="winner">
          <span class="muted">직전 거수 확정</span>
          <strong>{{ winner.name }}</strong>
          <button
            class="btn ghost small"
            type="button"
            :disabled="round?.refunded"
            @click="run(game.refundWinner())"
          >
            {{ round?.refunded ? '복구 완료' : '횟수 1회 복구' }}
          </button>
        </div>

        <div class="actions">
          <button class="btn" type="button" @click="run(game.openRound())">
            {{ (round?.id ?? 0) + 1 }}번 문제 열기
          </button>
          <button class="btn ghost" type="button" :disabled="!isOpen" @click="run(game.closeRound())">
            마감
          </button>
        </div>
        <p class="muted">문제를 열면 거수가 시작되고, 첫 거수가 확정되면 자동으로 마감돼요.</p>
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
          <li v-for="t in rows" :key="t.id" :class="{ won: t.id === round?.winnerTeamId }">
            <span class="name">{{ t.name }}</span>
            <span class="muted">사용 {{ t.used }}</span>
            <strong class="left">남음 {{ t.remaining }}</strong>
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

.winner {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 14px;
  background: var(--primary-faint);
}
.winner strong {
  flex: 1;
  font-size: 18px;
  color: var(--primary-strong);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
