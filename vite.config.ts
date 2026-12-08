import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

// GitHub Pages 의 하위 경로(<user>.github.io/<repo>/)에서도 동작하도록 상대 경로로 빌드합니다.
export default defineConfig({
  base: './',
  plugins: [vue()],
  test: {
    include: ['src/**/*.test.ts', 'supabase/**/*.test.ts'],
    environment: 'node',
  },
})
