import { within } from './startup'

export const RELEASE_BASE = '/football-tracker/'

class CacheRepairError extends Error {}

export function cacheRepairCode(error: unknown) {
  return error instanceof CacheRepairError ? error.message : 'CACHE_INSTALL_FAILED'
}

function workerUrl(version: string, repair?: string) {
  const query = new URLSearchParams({ v: version })
  if (repair) query.set('repair', repair)
  return `${RELEASE_BASE}sw.js?${query}`
}

export async function registerRelease(version: string) {
  if (!('serviceWorker' in navigator)) return
  const registration = await within(navigator.serviceWorker.getRegistration(RELEASE_BASE), 5000)
  const workers = [registration?.installing, registration?.waiting, registration?.active]
  if (workers.some(worker => {
    const installed = worker && new URL(worker.scriptURL).searchParams.get('v')
    return installed && /^\d+\.\d+\.\d+$/.test(installed) && installed.localeCompare(version, 'en', { numeric: true }) >= 0
  })) return
  // An offline fallback document may be older than a worker already installing.
  // The worker verifies its release before activation, including this case.
  await within(navigator.serviceWorker.register(workerUrl(version), { scope: RELEASE_BASE, updateViaCache: 'none' }), 7500)
}

export async function repairAppCache(): Promise<void> {
  if (!('serviceWorker' in navigator)) throw new CacheRepairError('CACHE_UNAVAILABLE')
  const controller = new AbortController()
  const repair = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  let version: string
  try {
    version = await within((async () => {
      const response = await fetch(`${RELEASE_BASE}app-release.json?repair=${repair}`, { cache: 'no-store', signal: controller.signal })
      if (!response.ok) throw new Error()
      const release = await response.json()
      if (typeof release.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(release.version)) throw new Error()
      return release.version
    })(), 5000, () => controller.abort())
  } catch { throw new CacheRepairError('CACHE_RELEASE_UNREACHABLE') }

  const script = workerUrl(version, repair)
  try {
    const registration = await within(navigator.serviceWorker.register(script, { scope: RELEASE_BASE, updateViaCache: 'none' }), 7500)
    await new Promise<void>((resolve, reject) => {
      const observed = new Set<ServiceWorker>()
      const cleanup = () => {
        clearTimeout(timer)
        registration.removeEventListener('updatefound', check)
        for (const worker of observed) worker.removeEventListener('statechange', check)
      }
      const check = () => {
        for (const worker of [registration.installing, registration.waiting, registration.active]) {
          if (!worker || worker.scriptURL !== new URL(script, location.href).href) continue
          if (worker.state === 'activated') { cleanup(); resolve(); return }
          if (!observed.has(worker)) { observed.add(worker); worker.addEventListener('statechange', check) }
        }
        if ([...observed].some(worker => worker.state === 'redundant')) { cleanup(); reject(new Error()); }
      }
      const timer = setTimeout(() => { cleanup(); reject(new Error()) }, 20000)
      registration.addEventListener('updatefound', check)
      check()
    })
  } catch { throw new CacheRepairError('CACHE_INSTALL_FAILED') }
  // One explicit action reloads once. No controllerchange-driven reloads.
  location.reload()
}
