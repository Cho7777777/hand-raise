<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ remaining: number; max: number }>()

// 총 횟수가 많아도 한 줄이 넘치지 않도록 최대 12개까지만 점으로 표시합니다.
const shown = computed(() => Math.min(props.max, 12))
const filled = computed(() => Math.min(props.remaining, shown.value))
</script>

<template>
  <div class="dots" :aria-label="`남은 횟수 ${remaining} / ${max}`">
    <span v-for="i in shown" :key="i" class="dot" :class="{ on: i <= filled }" />
    <span v-if="max > 12" class="more">+{{ max - 12 }}</span>
  </div>
</template>

<style scoped>
.dots {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.dot {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--line);
}
.dot.on {
  background: var(--primary);
}
.more {
  font-size: 12px;
  color: var(--ink-sub);
}
</style>
