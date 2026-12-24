import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { getSupabase, isSupabaseConfigured } from './supabase'
import { oauthRedirectUrl } from './oauthRedirect'
import { clearLastRoute } from './lastRoute'
import { clearSupabaseAuthCallbackHash, hasOAuthReturn } from './oauthCallback'
import { saveLocalModePreference } from './localMode'
import { singleFlight, StartupTimeout, within } from './startup'
import type { Session, User } from '@supabase/supabase-js'

interface AuthContextType {
  session: Session | null
  user: User | null
  loading: boolean
  startupError: boolean
  diagnostic: { code: string; elapsed: number } | null
  signInWithGoogle: () => Promise<void>
  signOut: () => Promise<void>
  retryStartup: () => void
}

const AuthContext = createContext<AuthContextType>({
  session: null,
  user: null,
  loading: true,
  startupError: false,
  diagnostic: null,
  signInWithGoogle: async () => {},
  signOut: async () => {},
  retryStartup: () => {},
})

const AUTH_TIMEOUT_MS = 6500
const getInitialSession = singleFlight(async (callback: boolean) => {
  const client = getSupabase()
  if (!client) throw new Error('Supabase client is unavailable')
  if (callback && (await client.auth.initialize()).error) throw new OAuthStartupError()
  return await client.auth.getSession()
})
class OAuthStartupError extends Error {}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(true)
  const [diagnostic, setDiagnostic] = useState<AuthContextType['diagnostic']>(null)
  const [attempt, setAttempt] = useState(0)
  const resumeRetried = useRef(false)
  const retryStartup = useCallback(() => setAttempt(value => value + 1), [])

  useEffect(() => {
    if (!isSupabaseConfigured) {
      setLoading(false)
      return
    }

    let active = true
    let initialSessionResolved = false
    let unsubscribe: (() => void) | undefined
    const started = performance.now()
    const callback = hasOAuthReturn(window.location)
    setLoading(true)
    setDiagnostic(null)

    const resolveInitialSession = async () => {
      try {
        // Client construction is inside the mounted async path: a Safari
        // storage exception becomes recovery UI instead of a pre-React crash.
        const client = getSupabase()
        if (!client) throw new Error('Supabase client is unavailable')
        const { data: { subscription } } = client.auth.onAuthStateChange((event, session) => {
          if (!active) return
          // getSession() is the only startup authority. In particular, an
          // INITIAL_SESSION null is not a confirmed logout while Safari/PWA
          // storage and an OAuth callback are still settling.
          if (!initialSessionResolved) return
          if (event === 'SIGNED_OUT') setSession(null)
          else if (event === 'INITIAL_SESSION' || event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') setSession(session)
          if (session) clearSupabaseAuthCallbackHash()
        })
        unsubscribe = () => subscription.unsubscribe()
        // In supabase-js v2 this awaits detectSessionInUrl initialization,
        // including the implicit hash callback used by this app.
        let { data: { session }, error } = await within(getInitialSession(callback), AUTH_TIMEOUT_MS)
        if (active && error?.name === 'AuthRetryableFetchError' && navigator.onLine) {
          const retry = await within(getInitialSession(callback), AUTH_TIMEOUT_MS)
          session = retry.data.session
          error = retry.error
        }
        if (error) throw error
        if (!active) return
        initialSessionResolved = true
        setSession(session)
        if (session) clearSupabaseAuthCallbackHash()
      } catch (error) {
        if (!active) return
        const code = error instanceof StartupTimeout ? 'AUTH_TIMEOUT' : error instanceof OAuthStartupError ? 'AUTH_CALLBACK_FAILED' : 'AUTH_SESSION_FAILED'
        setDiagnostic({ code, elapsed: performance.now() - started })
      } finally {
        if (active) setLoading(false)
      }
    }
    void resolveInitialSession()

    return () => {
      active = false
      unsubscribe?.()
    }
  }, [attempt])

  useEffect(() => {
    if (!diagnostic || loading) return
    const resume = () => {
      if (resumeRetried.current || document.visibilityState !== 'visible' || !navigator.onLine) return
      resumeRetried.current = true
      retryStartup()
    }
    window.addEventListener('online', resume)
    window.addEventListener('pageshow', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener('online', resume)
      window.removeEventListener('pageshow', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [diagnostic, loading, retryStartup])

  const signInWithGoogle = async () => {
    const started = performance.now()
    try {
      const client = getSupabase()
      if (!client) return
      const { data, error } = await within(client.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: oauthRedirectUrl(window.location.origin, import.meta.env.BASE_URL), skipBrowserRedirect: true },
      }), AUTH_TIMEOUT_MS)
      if (error) throw error
      if (data.url) window.location.assign(data.url)
    } catch (error) {
      setDiagnostic({ code: error instanceof StartupTimeout ? 'AUTH_TIMEOUT' : 'AUTH_SIGN_IN_FAILED', elapsed: performance.now() - started })
    }
  }

  const signOut = async () => {
    const client = getSupabase()
    if (!client) return
    // Signing out changes only the provider session. Keep the tracker usable in
    // local mode, with the same football repository and recovery snapshots.
    saveLocalModePreference()
    window.dispatchEvent(new Event('football-tracker-local-mode'))
    // A route is device UI state, but it must not reopen a private screen after logout.
    clearLastRoute()
    await client.auth.signOut()
  }

  return (
    <AuthContext.Provider value={{ session, user: session?.user ?? null, loading, startupError: diagnostic !== null, diagnostic, signInWithGoogle, signOut, retryStartup }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
