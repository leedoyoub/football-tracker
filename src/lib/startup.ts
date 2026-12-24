/** Pure startup policy so auth callback and route-restore ordering stays testable. */
export type StartupState = {
  authLoading: boolean
  authError: boolean
  isSupabaseConfigured: boolean
  hasUser: boolean
  localOnly: boolean
  routeRestored: boolean
  oauthCallback?: boolean
}

export function canUseApp({ isSupabaseConfigured, hasUser, localOnly }: StartupState): boolean {
  return !isSupabaseConfigured || hasUser || localOnly
}

export function shouldRestoreLastRoute(state: StartupState): boolean {
  const canSkipAuth = state.localOnly && !state.oauthCallback
  return canUseApp(state) && !state.routeRestored && (canSkipAuth || !state.authLoading && !state.authError)
}

export function startupScreen(state: StartupState): 'loading' | 'error' | 'auth-entry' | 'app' {
  if (!state.localOnly || state.oauthCallback) {
    if (state.authLoading) return 'loading'
    if (state.authError) return 'error'
  }
  if (!canUseApp(state)) return 'auth-entry'
  if (!state.routeRestored) return 'loading'
  return 'app'
}

export class StartupTimeout extends Error {}

export function within<T>(work: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new StartupTimeout()); onTimeout?.() }, ms)
    work.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

/** A retry may wait on an SDK operation already in flight without starting another. */
export function singleFlight<T, Args extends unknown[]>(operation: (...args: Args) => Promise<T>): (...args: Args) => Promise<T> {
  let pending: Promise<T> | undefined
  return (...args) => pending ??= Promise.resolve().then(() => operation(...args)).finally(() => { pending = undefined })
}
