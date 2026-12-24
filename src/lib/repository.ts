import { POSITIONS, type AppState, type Player } from '../types';
import { saveToIndexedDB } from './db';
import { readLocalCopy, readMirrorCopy, type DataCopy } from './recoveryBackup';
import { BACKUP_KEY, EMERGENCY_PREFIX, MAX_SNAPSHOTS, recoveryKeys, STORAGE_KEY } from './storageKeys';
export { STORAGE_KEY, LEGACY_STORAGE_KEYS } from './storageKeys';
import { validateState } from './validation';
import { sanitizeDraftLifecycle } from './draftLifecycle';
import { reconcileChampionsPairingIds } from '../engine/competition';
import { normalizeMatchCompetitionIdentity } from '../engine/competitionContext';
import { measureInDevelopment } from './developmentMeasurement'

export type DurableSaveResult = { primarySaved: true; mirrorSaved: boolean; mirrorError?: string }

/** Parse and normalize without changing durable storage or the live Store. */
export function prepareImportData(jsonString: string): AppState {
  const parsed = JSON.parse(jsonString)
  if (!validateState(parsed)) throw new Error('Invalid JSON structure')
  const migrated = sanitizeDraftLifecycle({ ...parsed, matches: parsed.matches.map(normalizeMatchCompetitionIdentity) })
  return { ...migrated, matches: reconcileChampionsPairingIds(migrated.matches, migrated.competitionStates) }
}

function safelyRead(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}

function preserveRecoveryCopies(current: string | null) {
  if (!current) return
  // Recovery copies are best-effort. Their failure must never prevent the
  // primary write that makes the user's new match durable.
  try {
    for (let i = MAX_SNAPSHOTS - 1; i > 0; i--) {
      const old = safelyRead(`${EMERGENCY_PREFIX}${i}`)
      if (old) localStorage.setItem(`${EMERGENCY_PREFIX}${i + 1}`, old)
    }
    localStorage.setItem(`${EMERGENCY_PREFIX}1`, current)
    localStorage.setItem(BACKUP_KEY, current)
  } catch { /* Primary storage verification below remains authoritative. */ }
}
export function preservePreImportBackup() {
  try {
    const current = localStorage.getItem(STORAGE_KEY)
    if (current !== null) localStorage.setItem(BACKUP_KEY, current)
  } catch { throw new Error('Unable to preserve the current data before import.') }
}
function isQuotaError(error: unknown) { return error instanceof Error && /quota|capacity/i.test(error.name + error.message) }
type HydratedState =
  | { mode: 'writable' | 'read-only'; state: AppState; code?: string }
  | { mode: 'writable'; state: null; code?: undefined };

export class LocalDataError extends Error {
  readonly code: string;
  constructor(code: string) { super('Local storage recovery failed.'); this.code = code; }
}

function hydrated(state: AppState): AppState {
  const normalized = sanitizeDraftLifecycle({
    ...state,
    players: state.players.map((player: Player) => ({
      ...player,
      position: POSITIONS.includes(player.position) ? player.position : 'CM',
      teamIds: player.teamIds ?? (player.teamId ? [player.teamId] : []),
    })),
  });
  return { ...normalized, matches: reconcileChampionsPairingIds(normalized.matches.map(normalizeMatchCompetitionIdentity), normalized.competitionStates) };
}

export const LocalRepository = {
  async loadAppState(): Promise<HydratedState> {
    const primary = readLocalCopy(STORAGE_KEY);
    if (primary.kind === 'valid') return { mode: 'writable', state: hydrated(primary.state) };

    const mirror = await readMirrorCopy();
    const codes: Record<DataCopy['kind'], string> = {
      empty: '', valid: '', invalid: 'LOCAL_DATA_INVALID', unavailable: 'LOCAL_STORAGE_UNAVAILABLE', timeout: 'INDEXEDDB_TIMEOUT',
    };
    const mirrorCode = mirror.kind === 'unavailable' ? 'INDEXEDDB_UNAVAILABLE' : codes[mirror.kind];
    let code = codes[primary.kind] || mirrorCode;
    if (mirror.kind === 'valid') return { mode: 'read-only', state: hydrated(mirror.state), code: code || 'RECOVERY_COPY_ONLY' };

    for (const [key] of recoveryKeys) {
      const backup = readLocalCopy(key);
      if (backup.kind === 'valid') return { mode: 'read-only', state: hydrated(backup.state), code: code || 'RECOVERY_COPY_ONLY' };
      code ||= codes[backup.kind];
    }

    if (code) throw new LocalDataError(code);
    return { mode: 'writable', state: null };
  },

  async getAppState(): Promise<AppState | null> {
    return (await this.loadAppState()).state;
  },

  async saveAppState(state: AppState): Promise<DurableSaveResult> {
    return measureInDevelopment('LocalRepository.saveAppState', async () => {
    // Serialize and validate before touching any durable source. This makes a
    // reported successful match save mean primary browser storage was proven.
    if (!measureInDevelopment('validation', () => validateState(state))) throw new Error('Invalid state structure, saving aborted.');
    let serialized: string
    try { serialized = measureInDevelopment('JSON.stringify', () => JSON.stringify(state)) } catch { throw new Error('Primary storage serialization failed.') }

    let current: string | null
    try { current = localStorage.getItem(STORAGE_KEY) } catch { throw new Error('Primary storage save failed: existing data could not be read.') }
    const writePrimary = () => measureInDevelopment('localStorage write/read-back', () => {
      localStorage.setItem(STORAGE_KEY, serialized)
      const readBack = localStorage.getItem(STORAGE_KEY)
      if (readBack !== serialized) throw new Error('Primary storage read-back did not match the saved state.')
    })
    try {
      writePrimary()
    } catch (error) {
      // Do not free storage by deleting existing recovery copies. If quota is
      // exhausted, keep the last verified primary and report the failed save.
      if (!isQuotaError(error)) preserveRecoveryCopies(current)
      throw new Error(error instanceof Error ? `Primary storage save failed: ${error.message}` : 'Primary storage save failed.')
    }

    // Recovery is deliberately after the verified primary write. Safari
    // localStorage quota is shared with unrelated auth keys; recovery copies
    // are expendable and must never consume the room required by a Match save.
    // Legacy snapshots are recovery-only. Do not recreate a full-state ring in
    // localStorage after successful saves; it can starve iOS auth storage.

    // IndexedDB is a mirror only. A blocked transaction must not turn an
    // already verified localStorage save into a user-visible failed save.
    void saveToIndexedDB(STORAGE_KEY, state).catch(() => { /* Mirror is best-effort. */ })
    return { primarySaved: true, mirrorSaved: false, mirrorError: 'IndexedDB mirror pending.' }
    })
  },

  async exportData(): Promise<string> {
    const state = await this.getAppState();
    return JSON.stringify(state);
  },

  async importData(jsonString: string): Promise<void> {
    await this.saveAppState(prepareImportData(jsonString));
  }
};
