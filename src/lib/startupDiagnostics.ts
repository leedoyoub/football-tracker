import { APP_VERSION } from '../config'

export type StartupPhase = 'Application Loading' | 'Authentication' | 'Local Data Loading' | 'Screen Restoration' | 'Application Rendering' | 'Cache / Service Worker'

export function diagnosticText(phase: StartupPhase, code: string, elapsed: number) {
  return `Football Tracker v${APP_VERSION}\nStage: ${phase}\nCode: ${code}\nElapsed: ${Math.max(0, Math.round(elapsed))} ms`
}

export async function copyDiagnostic(text: string) {
  try { await navigator.clipboard.writeText(text); return true } catch { return false }
}
