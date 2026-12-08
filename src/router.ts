import { ref } from 'vue'

export type RouteName = 'play' | 'admin' | 'screen'

function parse(hash: string): RouteName {
  const path = hash.replace(/^#\/?/, '')
  if (path === 'admin') return 'admin'
  if (path === 'screen') return 'screen'
  return 'play'
}

/** GitHub Pages 에서는 서버 라우팅이 없으므로 해시 라우팅을 사용합니다. */
export const route = ref<RouteName>(parse(location.hash))
window.addEventListener('hashchange', () => {
  route.value = parse(location.hash)
})
