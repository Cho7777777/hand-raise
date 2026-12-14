const DEVICE_KEY = 'hand-raise:device-id'

/** 터치 대결에서 기기를 구분하는 값. 브라우저에 한 번 만들어 두고 계속 씁니다. */
export function getDeviceId(): string {
  try {
    const saved = localStorage.getItem(DEVICE_KEY)
    if (saved && saved.length >= 8 && saved.length <= 64) return saved
    const id = makeId()
    localStorage.setItem(DEVICE_KEY, id)
    return id
  } catch {
    return makeId()
  }
}

function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}
