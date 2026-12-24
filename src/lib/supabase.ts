import { createClient } from '@supabase/supabase-js'
import type { SupabaseClient } from '@supabase/supabase-js'
import { within } from './startup'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || ''
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || ''

// Cloud access is intentionally held off until a separately approved rollout.
export const isCloudSyncEnabled = false
export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey)

let client: SupabaseClient | null | undefined

const authFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input, window.location.href)
  if (url.origin !== new URL(supabaseUrl).origin || !url.pathname.includes('/auth/v1/')) return fetch(input, init)
  const controller = new AbortController()
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  const abort = () => controller.abort()
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  try {
    // Auth responses are small. Cover a stalled response body as well as headers.
    return await within(fetch(input, { ...init, signal: controller.signal }).then(async response => {
      await response.clone().arrayBuffer()
      return response
    }), 3500, abort)
  } finally { signal?.removeEventListener('abort', abort) }
}

/**
 * Deliberately create the browser client only after React has mounted. Safari
 * can deny Web Storage while restoring an OAuth tab; constructing the SDK at
 * module evaluation time used to leave index.html with an empty root.
 */
export function getSupabase(): SupabaseClient | null {
  if (client !== undefined) return client
  if (!isSupabaseConfigured) {
    client = null
    return client
  }

  client = createClient(supabaseUrl, supabaseAnonKey, {
    global: { fetch: authFetch },
      // Supabase owns OAuth callback parsing and session persistence. In
      // particular, getSession() waits for this browser initialization before
      // it resolves, so callers never need to inspect OAuth tokens themselves.
      auth: {
        detectSessionInUrl: true,
        persistSession: true,
        autoRefreshToken: true,
      },
    })
  return client
}
