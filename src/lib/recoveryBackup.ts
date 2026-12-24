import type { AppState } from '../types'
import { getFromIndexedDB, MirrorReadError } from './db'
import { recoveryKeys, STORAGE_KEY } from './storageKeys'
import { validateState } from './validation'

export type DataCopy = { kind: 'valid'; state: AppState } | { kind: 'empty' | 'invalid' | 'unavailable' | 'timeout' }

function checkedCopy(raw: unknown): DataCopy {
  if (raw === null) return { kind: 'empty' }
  try {
    const state: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
    return validateState(state) ? { kind: 'valid', state } : { kind: 'invalid' }
  } catch { return { kind: 'invalid' } }
}

export function readLocalCopy(key: string): DataCopy {
  try { return checkedCopy(localStorage.getItem(key)) }
  catch { return { kind: 'unavailable' } }
}

export async function readMirrorCopy(): Promise<DataCopy> {
  try { return checkedCopy(await getFromIndexedDB(STORAGE_KEY, true)) }
  catch (error) { return { kind: error instanceof MirrorReadError && error.code === 'INDEXEDDB_TIMEOUT' ? 'timeout' : 'unavailable' } }
}

const sensitiveField = /^(?:access_?token|refresh_?token|provider_?(?:refresh_?)?token|id_?token|authorization|oauth_?callback|debug(?:Info|Data)?|session|password)$/i

export async function emergencyBackups(onPrimary?: (backup: { source: string; json: string }) => void) {
  const backups: Array<{ source: string; json: string }> = []
  const issues: Array<{ source: string; kind: string }> = []
  const seen = new Set<string>()
  const add = (source: string, copy: DataCopy) => {
    if (copy.kind !== 'valid') {
      if (copy.kind !== 'empty') issues.push({ source, kind: copy.kind })
      return
    }
    const { teams, players, matches, competitionStates, draftMatch } = copy.state
    try {
      // Project the import schema and discard unexpected session/debug fields.
      const json = JSON.stringify({ teams, players, matches, competitionStates, draftMatch }, (key, value) => sensitiveField.test(key) ? undefined : value)
      if (seen.has(json)) return
      seen.add(json)
      backups.push({ source, json })
      if (source === 'primary') onPrimary?.({ source, json })
    } catch { issues.push({ source, kind: 'invalid' }) }
  }
  add('primary', readLocalCopy(STORAGE_KEY))
  const mirror = readMirrorCopy()
  for (const [key, source] of recoveryKeys) add(source, readLocalCopy(key))
  add('indexeddb', await mirror)
  return { backups, issues }
}
