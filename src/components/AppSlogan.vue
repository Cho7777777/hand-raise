<script setup lang="ts">
// 슬로건 전용 굵은 압축 서체(Anton, OFL). 영문·숫자 글리프만 들어 있어 라틴 범위만 불러옵니다.
import '@fontsource/anton/latin-400.css'
import { SLOGAN } from '../config'

withDefaults(defineProps<{ size?: 'sm' | 'lg'; onPrimary?: boolean }>(), {
  size: 'sm',
  onPrimary: false,
})
</script>

<template>
  <p class="slogan" :class="[size, { 'on-primary': onPrimary }]">{{ SLOGAN }}</p>
</template>

<style scoped>
.slogan {
  margin: 0;
  /* 행사 슬로건 이미지처럼: 굵고 좁은 대문자를 오른쪽으로 기울임 */
  font-family: 'Anton', 'Impact', 'Arial Narrow Bold', sans-serif;
  font-weight: 400;
  text-transform: uppercase;
  letter-spacing: 0.01em;
  line-height: 1;
  display: inline-block;
  transform: skewX(-10deg);
  transform-origin: left bottom;
  white-space: nowrap;
  color: var(--primary);
  user-select: none;
  transition: color 0.3s;
}
.sm {
  font-size: 26px;
}
.lg {
  font-size: clamp(32px, 3.8vw, 52px);
}
.on-primary {
  color: #fff;
}
</style>
