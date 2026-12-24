import { APP_VERSION } from './config'
import { emergencyBackups } from './lib/recoveryBackup'
import { cacheRepairCode, registerRelease, repairAppCache } from './lib/cacheRecovery'
import { copyDiagnostic, diagnosticText } from './lib/startupDiagnostics'

declare const __FOOTBALL_TRACKER_RELEASE__: boolean

const started = performance.now()
let mounted = false
let shown = false

function showBootError(code = 'APP_MODULE_LOAD_FAILED') {
  if (mounted || shown) return
  clearTimeout(watchdog)
  const panel = document.querySelector<HTMLTemplateElement>('#startup-recovery')
  const root = document.getElementById('root')
  if (!root || !panel) return
  shown = true
  root.replaceChildren(panel.content.cloneNode(true))
  const diagnostics = root.querySelector('textarea')!
  const status = root.querySelector<HTMLElement>('[data-status]')!
  const showDiagnostic = (failure: string, phase: 'Application Loading' | 'Cache / Service Worker' = 'Application Loading', elapsed = performance.now() - started) => {
    diagnostics.value = diagnosticText(phase, failure, elapsed)
  }
  showDiagnostic(code)

  const addBackup = ({ source, json }: { source: string; json: string }) => {
    const link = document.createElement('a')
    link.download = `football-tracker-${source}.json`
    link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
    link.textContent = `Download ${source} JSON`
    root.querySelector('[data-backups]')!.append(link)
    window.addEventListener('pagehide', () => URL.revokeObjectURL(link.href), { once: true })
  }
  const backup = root.querySelector<HTMLButtonElement>('[data-backup]')!
  backup.onclick = async () => {
    backup.disabled = true
    status.textContent = 'Checking local copies…'
    const { backups, issues } = await emergencyBackups(addBackup)
    for (const copy of backups) if (copy.source !== 'primary') addBackup(copy)
    status.textContent = backups.length ? `${backups.length} distinct verified ${backups.length === 1 ? 'copy' : 'copies'} available.` : 'No verified backup is available.'
    if (issues.length) status.textContent += ` Unable to verify: ${issues.map(issue => issue.source).join(', ')}.`
  }
  const repair = root.querySelector<HTMLButtonElement>('[data-repair]')!
  repair.onclick = async () => {
    repair.disabled = true
    const pending = performance.now()
    status.textContent = 'Checking for a complete app release…'
    try { await repairAppCache() } catch (error) {
      showDiagnostic(cacheRepairCode(error), 'Cache / Service Worker', performance.now() - pending)
      status.textContent = 'Cache repair could not finish. Try again when the connection is stable.'
      repair.disabled = false
    }
  }
  root.querySelector<HTMLButtonElement>('[data-copy]')!.onclick = async () => {
    if (await copyDiagnostic(diagnostics.value)) status.textContent = 'Diagnostics copied.'
    else { diagnostics.focus(); diagnostics.select(); status.textContent = 'Select and copy the diagnostic text.' }
  }
  root.querySelector<HTMLButtonElement>('[data-reload]')!.onclick = () => location.reload()
}

const watchdog = setTimeout(() => showBootError('APP_MODULE_TIMEOUT'), 12000)
const onError = (event: Event) => {
  if (event.target instanceof HTMLScriptElement || event.target === window) showBootError()
}
window.__footballTrackerBootError = showBootError
window.__footballTrackerMarkMounted = () => {
  mounted = true
  clearTimeout(watchdog)
  window.removeEventListener('error', onError, true)
}
window.addEventListener('error', onError, true)
window.addEventListener('unhandledrejection', () => { if (!mounted) showBootError('APP_START_REJECTED') })

if (__FOOTBALL_TRACKER_RELEASE__) {
  const register = () => { void registerRelease(APP_VERSION).catch(() => {}) }
  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
}
