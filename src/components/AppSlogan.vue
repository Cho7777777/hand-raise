<script setup lang="ts">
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
  font-weight: 900;
  letter-spacing: -0.02em;
  line-height: 1.1;
  color: var(--primary);
  user-select: none;
  transition: color 0.3s;
}
.sm {
  font-size: 24px;
}
.lg {
  font-size: clamp(28px, 3.4vw, 44px);
}
.on-primary {
  color: #fff;
}
</style>
