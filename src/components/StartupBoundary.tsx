import { Component, createContext, useContext, useState, type ReactNode } from 'react'
import { emergencyBackups } from '../lib/recoveryBackup'
import { cacheRepairCode, repairAppCache } from '../lib/cacheRecovery'
import { copyDiagnostic, diagnosticText, type StartupPhase } from '../lib/startupDiagnostics'

const StartupMode = createContext({ safeMode: false, enterSafeMode: () => {}, resumeFromHome: () => {} })

export function StartupModeProvider({ children }: { children: ReactNode }) {
  const [safeMode, setSafeMode] = useState(false)
  return <StartupMode.Provider value={{ safeMode, enterSafeMode: () => setSafeMode(true), resumeFromHome: () => setSafeMode(false) }}>{children}</StartupMode.Provider>
}

export function useStartupMode() { return useContext(StartupMode) }

export function BootstrapShell({ message = 'Loading your tracker…' }: { message?: string }) {
  return <div role="status" className="flex min-h-[100dvh] items-center justify-center bg-zinc-950 px-6 text-center text-sm text-zinc-400">{message}</div>
}

export class StartupBoundary extends Component<{ children: ReactNode }, { failed: boolean; attempt: number }> {
  state = { failed: false, attempt: 0 }
  started = performance.now()

  static getDerivedStateFromError() { return { failed: true } }

  retry = () => {
    this.started = performance.now()
    this.setState(({ attempt }) => ({ failed: false, attempt: attempt + 1 }))
  }

  render() {
    if (this.state.failed) return <StartupRecovery phase="Application Rendering" code="RENDER_FAILED" elapsed={performance.now() - this.started} onRetry={this.retry} onSafeMode={this.retry} />
    return <div key={this.state.attempt} className="contents">{this.props.children}</div>
  }
}

const button = 'mt-2 w-full rounded-xl bg-zinc-800 px-4 py-3 text-sm font-semibold text-zinc-100 disabled:opacity-60'

type RecoveryProps = {
  phase?: StartupPhase
  code?: string
  elapsed?: number
  onRetry?: () => void
  onSafeMode?: () => void
  onLocalMode?: () => void
  children?: ReactNode
}

export function StartupRecovery({ phase, code, elapsed = 0, onRetry, onSafeMode, onLocalMode, children }: RecoveryProps) {
  const { enterSafeMode } = useStartupMode()
  const [backup, setBackup] = useState<Awaited<ReturnType<typeof emergencyBackups>>['backups']>([])
  const [reading, setReading] = useState(false)
  const [repairing, setRepairing] = useState(false)
  const [status, setStatus] = useState('')
  const [cacheDiagnostic, setCacheDiagnostic] = useState<{ code: string; elapsed: number } | null>(null)
  const diagnostics = cacheDiagnostic ? diagnosticText('Cache / Service Worker', cacheDiagnostic.code, cacheDiagnostic.elapsed) : phase && code ? diagnosticText(phase, code, elapsed) : ''

  async function exportCopies() {
    setReading(true)
    setStatus('Checking local copies…')
    const result = await emergencyBackups(primary => setBackup([primary]))
    setBackup(result.backups)
    const issues = result.issues.map(issue => issue.source).join(', ')
    setStatus((result.backups.length ? `${result.backups.length} distinct verified ${result.backups.length === 1 ? 'copy is' : 'copies are'} available.` : 'No verified backup is available.') + (issues ? ` Unable to verify: ${issues}.` : ''))
    setReading(false)
  }

  function download({ source, json }: (typeof backup)[number]) {
    const link = document.createElement('a')
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
    link.download = `football-tracker-${source}.json`
    link.href = url
    document.body.append(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 60000)
  }

  async function repair() {
    setRepairing(true)
    setStatus('Checking for a complete app release…')
    const started = performance.now()
    try { await repairAppCache() } catch (error) {
      setCacheDiagnostic({ code: cacheRepairCode(error), elapsed: performance.now() - started })
      setStatus('Cache repair could not finish. Try again when the connection is stable.')
      setRepairing(false)
    }
  }

  return <main className="flex min-h-[100dvh] items-center justify-center bg-zinc-950 px-6 py-8 text-white">
    <div className="w-full max-w-sm rounded-3xl border border-white/10 bg-zinc-900 p-6">
      <h1 className="text-lg font-bold">{children ? 'Football Tracker Safe Mode' : 'Something went wrong while starting Football Tracker.'}</h1>
      {children || <p className="mt-2 text-sm leading-6 text-zinc-400">Use Emergency Backup to download verified copies from this device.</p>}
      {onRetry && <button type="button" onClick={onRetry} className="mt-4 w-full rounded-xl bg-white px-4 py-3 text-sm font-bold text-black">Retry Startup</button>}
      {onSafeMode && <button type="button" onClick={() => { enterSafeMode(); onSafeMode() }} className={button}>Safe Mode</button>}
      {onLocalMode && <button type="button" onClick={onLocalMode} className={button}>Continue in local mode</button>}
      <button type="button" disabled={reading} onClick={() => { void exportCopies() }} className={button}>Emergency Backup</button>
      {backup.map(copy => <button type="button" key={copy.source} onClick={() => download(copy)} className={button}>Download {copy.source} JSON</button>)}
      <button type="button" disabled={repairing} onClick={() => { void repair() }} className={button}>Repair App Cache</button>
      <button type="button" onClick={() => window.location.reload()} className={button}>Reload App</button>
      {diagnostics && <><textarea readOnly aria-label="Startup diagnostics" rows={4} value={diagnostics} className="mt-4 w-full rounded-lg bg-zinc-950 p-2 text-xs text-zinc-300" />
        <button type="button" onClick={async () => setStatus(await copyDiagnostic(diagnostics) ? 'Diagnostics copied.' : 'Select and copy the diagnostic text.')} className={button}>Copy Diagnostics</button></>}
      {status && <p role="status" className="mt-3 text-sm text-zinc-300">{status}</p>}
    </div>
  </main>
}
