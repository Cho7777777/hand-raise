<script setup lang="ts">
import { route } from './router'
import AdminView from './views/AdminView.vue'
import PlayView from './views/PlayView.vue'
import ScreenView from './views/ScreenView.vue'
</script>

<template>
  <AdminView v-if="route === 'admin'" />
  <ScreenView v-else-if="route === 'screen'" />
  <PlayView v-else />
</template>
