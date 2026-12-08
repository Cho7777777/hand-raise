import { createLocalBackend } from './local'
import { createSupabaseBackend } from './supabase'
import type { Backend } from './types'

export type { AdminResult, Backend, JoinResult } from './types'

let backend: Backend | null = null

export function getBackend(): Backend {
  if (!backend) {
    const url = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim()
    const key = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim()
    backend = url && key ? createSupabaseBackend(url, key) : createLocalBackend()
  }
  return backend
}
