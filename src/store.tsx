import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { AppState, CompetitionState, Match, Player, Team } from './types'
import { LocalDataError, LocalRepository, prepareImportData, preservePreImportBackup, type DurableSaveResult } from './lib/repository'
import { STATIC_TEAMS, currentStaticTeams, withStaticTeams } from './data/teams'
import { assertRosterCapacity, currentTeamIds } from './lib/roster'
import { applySquadImport, type SquadImportItem } from './lib/squadImport'
import { SyncManager } from './lib/sync'
import { useAuth } from './lib/auth'
import { isCloudSyncEnabled } from './lib/supabase'
import { BootstrapShell, StartupRecovery, useStartupMode } from './components/StartupBoundary'
import { singleFlight } from './lib/startup'
import { reconcileCompetitionRevisions, reviseChangedMatch, sameRawFootballValue, sameRawMatch, type CompetitionRevisions } from './engine/competitionRevision'
import { clearGlobalRankingCache } from './engine/stats'
import { competitionMutationSafety, reconcileChampionsPairingIds, reconcileSeasonCompletionMarkers } from './engine/competition'
import { preserveRecordedAt, recordNewMatch } from './engine/matchRecording'
import { createPersistenceQueue } from './lib/persistenceQueue'
import { sanitizeDraftLifecycle } from './lib/draftLifecycle'
import { measureInDevelopment } from './lib/developmentMeasurement'
import { performAtomicImport } from './lib/importTransaction'
import { validateMatchMetadataMutation } from './lib/matchMetadata'

type StoreSnapshot = { data: AppState; competitionRevisions: CompetitionRevisions; teamCatalogRevision: number }
type MatchSaveResult = DurableSaveResult & { superseded?: true }

interface StoreValue extends AppState {
  readOnly: boolean
  recovery?: { code: string; elapsed: number; retry: () => void }
  competitionRevisions: CompetitionRevisions
  competitionCacheOwner: object
  teamCatalogRevision: number
  persistenceStatus: 'saved' | 'pending' | 'error'
  retryPersistence: () => Promise<void>
  addTeam: (team: Omit<Team, 'id'> & { id?: string }) => string
  updateTeam: (id: string, team: Partial<Team>) => void
  addPlayer: (player: Omit<Player, 'id'> & { id?: string }) => string
  updatePlayer: (id: string, player: Partial<Player>) => void
  importPlayers: (players: SquadImportItem[]) => void
  addMatch: (match: Omit<Match, 'id'> & { id?: string }) => string
  saveMatchDurably: (match: Match) => Promise<MatchSaveResult>
  updateMatch: (id: string, match: Match) => void
  saveDraftMatch: (match: Match) => void
  clearDraftMatch: () => void
  importAppState: (json: string) => Promise<void>
  deleteMatch: (id: string) => void
  deleteAllMatches: () => void
  setChampionsDraw: (season: string, teamIds: string[]) => void
  completeSeason: (season: string) => void
}

const StoreContext = createContext<StoreValue | null>(null)

function reconcileTeamCatalog(snapshot: AppState): AppState {
  const teams = withStaticTeams(snapshot.teams)
  return teams === snapshot.teams ? snapshot : { ...snapshot, teams }
}

function reconcilePersistedState(snapshot: AppState): AppState {
  const matches = reconcileChampionsPairingIds(snapshot.matches, snapshot.competitionStates)
  return matches === snapshot.matches ? snapshot : { ...snapshot, matches }
}

function sameTeamCatalog(left: Team[], right: Team[]): boolean {
  return left.length === right.length && left.every((team, index) => team.id === right[index]?.id)
}

function reconcileRepositorySnapshot(current: StoreSnapshot, incoming: AppState): StoreSnapshot {
  incoming = sanitizeDraftLifecycle(incoming)
  const competitionRevisions = reconcileCompetitionRevisions(current.competitionRevisions, current.data.matches, incoming.matches)
  const data: AppState = {
    ...incoming,
    teams: sameRawFootballValue(current.data.teams, incoming.teams) ? current.data.teams : incoming.teams,
    players: sameRawFootballValue(current.data.players, incoming.players) ? current.data.players : incoming.players,
    matches: competitionRevisions === current.competitionRevisions ? current.data.matches : incoming.matches,
    competitionStates: sameRawFootballValue(current.data.competitionStates ?? [], incoming.competitionStates ?? []) ? current.data.competitionStates : incoming.competitionStates,
  }
  if (sameRawFootballValue(current.data, data)) return current
  return { data, competitionRevisions, teamCatalogRevision: sameTeamCatalog(current.data.teams, incoming.teams) ? current.teamCatalogRevision : current.teamCatalogRevision + 1 }
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const { safeMode } = useStartupMode()
  const competitionCacheOwner = useMemo(() => ({}), [])
  const [snapshot, setSnapshot] = useState<StoreSnapshot>({ data: { teams: STATIC_TEAMS, players: [], matches: [], competitionStates: [] }, competitionRevisions: {}, teamCatalogRevision: 0 })
  const state = snapshot.data
  const [hydration, setHydration] = useState<'loading' | 'ready' | 'error'>('loading')
  const [attempt, setAttempt] = useState(0)
  const retryHydration = useCallback(() => setAttempt(value => value + 1), [])
  const [readData] = useState(() => singleFlight(() => LocalRepository.loadAppState()))
  const [storageDiagnostic, setStorageDiagnostic] = useState({ code: 'LOCAL_DATA_LOAD_FAILED', elapsed: 0 })
  const [readOnly, setReadOnly] = useState(false)
  const recoverySeen = useRef(false)
  const canWrite = useRef(false)
  const [persistenceStatus, setPersistenceStatus] = useState<'saved' | 'pending' | 'error'>('saved')
  const snapshotRef = useRef(snapshot)
  const persistenceQueue = useRef(createPersistenceQueue(LocalRepository.saveAppState))
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const draftEpoch = useRef(0)
  const draftNeedsRetry = useRef(false)
  const persistenceEpoch = useRef(0)
  const saveRequest = useRef(0)
  const unsaved = useRef(false)
  const verifiedState = useRef(snapshot.data)
  const importing = useRef(false)
  const importBarrier = useRef<Promise<void> | undefined>(undefined)
  const afterImport = useRef<Array<() => void>>([])
  /** Finalised IDs reject any late editor-effect checkpoint for that draft. */
  const finalizingDraftIds = useRef(new Set<string>())
  const publishSnapshot = useCallback((next: StoreSnapshot) => {
    snapshotRef.current = next
    setSnapshot(next)
  }, [])

  const persistLatest = useCallback((read: () => AppState, valid?: () => boolean, onSaved?: (next: AppState) => void, track = true, sync = true) => {
    if (!canWrite.current) return Promise.reject(new Error('Local data is read-only.'))
    const epoch = persistenceEpoch.current
    const request = track ? ++saveRequest.current : saveRequest.current
    if (track) { unsaved.current = true; setPersistenceStatus('pending') }
    return persistenceQueue.current.enqueueLatest(read, () => canWrite.current && epoch === persistenceEpoch.current && (!valid || valid()), next => {
      const prior = verifiedState.current
      verifiedState.current = next
      onSaved?.(next)
      if (request === saveRequest.current && !draftTimer.current && sameRawFootballValue(snapshotRef.current.data, next)) { unsaved.current = false; setPersistenceStatus('saved') }
      if (sync) void SyncManager.queueStateChange(prior, next).then(() => SyncManager.syncNow()).catch(() => console.error('[Football Tracker sync] Cloud sync pending after verified local save.'))
    }).catch(error => {
      if (track && epoch === persistenceEpoch.current && (!valid || valid()) && request === saveRequest.current) setPersistenceStatus('error')
      throw error
    })
  }, [])
  const persistLocal = useCallback((next: AppState) => persistLatest(() => next), [persistLatest])
  const retryPersistence = useCallback(async () => {
    if (importBarrier.current) await importBarrier.current
    if (draftTimer.current) { clearTimeout(draftTimer.current); draftTimer.current = undefined }
    ++draftEpoch.current
    try { await persistLatest(() => snapshotRef.current.data) } catch { /* The persistent banner retains the retry action. */ }
  }, [persistLatest])

  useEffect(() => {
    let active = true
    const started = performance.now()
    const load = async () => {
      setHydration('loading')
      try {
        const first = await readData().catch(error => {
          if (error instanceof LocalDataError && /^INDEXEDDB_/.test(error.code)) return error
          throw error
        })
        if (!active) return
        const result = first instanceof LocalDataError ? await readData() : first
        if (!active) return
        const { state: saved, mode, code } = result
        if (!saved && recoverySeen.current) {
          setStorageDiagnostic({ code: 'RECOVERY_COPY_UNAVAILABLE', elapsed: performance.now() - started })
          setHydration('ready')
          return
        }
        recoverySeen.current = mode === 'read-only'
        if (saved) {
          verifiedState.current = saved
          publishSnapshot(reconcileRepositorySnapshot(snapshotRef.current, reconcileTeamCatalog(saved)))
        }
        setReadOnly(mode === 'read-only')
        if (code) setStorageDiagnostic({ code, elapsed: performance.now() - started })
        setHydration('ready')
      } catch (error) {
        if (!active) return
        setStorageDiagnostic({ code: error instanceof LocalDataError ? error.code : 'LOCAL_DATA_LOAD_FAILED', elapsed: performance.now() - started })
        setHydration('error')
      }
    }
    void load()
    return () => { active = false }
  }, [attempt, readData, publishSnapshot])

  useLayoutEffect(() => {
    canWrite.current = hydration === 'ready' && !readOnly && !safeMode
    return () => { canWrite.current = false }
  }, [hydration, readOnly, safeMode])

  useEffect(() => {
    if (!isCloudSyncEnabled || hydration !== 'ready' || !user || readOnly || safeMode) return
    let active = true
    const sync = async () => {
      try {
        const before = snapshotRef.current
        if (unsaved.current || draftTimer.current) return
        await SyncManager.syncNow()
        const restored = await LocalRepository.getAppState()
        if (active && restored && snapshotRef.current === before && !unsaved.current && !draftTimer.current) {
          const reconciled = sanitizeDraftLifecycle(reconcilePersistedState(reconcileTeamCatalog(restored)))
          verifiedState.current = restored
          publishSnapshot(reconcileRepositorySnapshot(snapshotRef.current, reconciled))
          if (reconciled !== restored) void persistLocal(reconciled).catch(() => console.error('[Football Tracker sync] Catalog update deferred.'))
        }
      } catch {
        // Cloud backup is non-critical to local startup.
        console.error('[Football Tracker sync] Post-auth sync deferred.')
      }
    }
    void sync()
    const onOnline = () => { void sync() }
    window.addEventListener('online', onOnline)
    return () => { active = false; window.removeEventListener('online', onOnline) }
  }, [hydration, user?.id, persistLocal, publishSnapshot, readOnly, safeMode])

  const update = useCallback(function update(fn: (prev: AppState) => AppState, revise?: (current: StoreSnapshot, prev: AppState, next: AppState) => Pick<StoreSnapshot, 'competitionRevisions' | 'teamCatalogRevision'>) {
    if (!canWrite.current) return
    // Keep the import replacement atomic while preserving edits requested
    // during its write. Replay their transformations against its final state.
    if (importing.current) { afterImport.current.push(() => update(fn, revise)); return }
    const current = snapshotRef.current
    const prev = current.data
    const next = fn(prev)
    if (next === prev) return
    if (draftTimer.current) { clearTimeout(draftTimer.current); draftTimer.current = undefined }
    ++draftEpoch.current
    publishSnapshot({ data: next, ...(revise?.(current, prev, next) ?? { competitionRevisions: current.competitionRevisions, teamCatalogRevision: current.teamCatalogRevision }) })
    void persistLatest(() => snapshotRef.current.data).catch(() => console.error('[Football Tracker storage] Primary save failed; changes remain visible for retry.'))
  }, [persistLatest, publishSnapshot])

  const saveMatchDurably = useCallback((match: Match) => measureInDevelopment('saveMatchDurably', async () => {
    if (importBarrier.current) await importBarrier.current
    if (!canWrite.current) throw new Error('Local data is read-only.')
    const before = snapshotRef.current
    const prior = before.data
    const previousMatch = prior.matches.find(item => item.id === match.id)
    const saved = previousMatch ? preserveRecordedAt(previousMatch, match) : recordNewMatch(match)
    const replacementProblem = (data: AppState): string | undefined => {
      const latest = data.matches.find(item => item.id === saved.id)
      if (previousMatch ? !latest || !sameRawMatch(previousMatch, latest) : latest) return 'This match changed while saving. Reopen the match before retrying.'
      if (!latest) return
      const metadata = validateMatchMetadataMutation(data, latest, saved)
      if (!metadata.safe) return metadata.message ?? 'The metadata replacement is no longer safe.'
      const safety = competitionMutationSafety(data.matches, latest, saved, currentStaticTeams(data.teams), data.players, data.competitionStates?.find(state => state.kind === 'champions-draw' && state.season === latest.season))
      if (!safety.safe) return safety.message ?? 'The competition replacement is no longer safe.'
    }
    const validateReplacement = (data: AppState) => {
      const problem = replacementProblem(data)
      if (problem) throw new Error(problem)
    }
    validateReplacement(prior)
    if (draftTimer.current) { clearTimeout(draftTimer.current); draftTimer.current = undefined }
    const cancelledDraftEpoch = ++draftEpoch.current
    finalizingDraftIds.current.add(saved.id)
    const withSavedMatch = (data: AppState): AppState => {
      const matches = data.matches.some(item => item.id === saved.id)
        ? data.matches.map(item => item.id === saved.id ? saved : item)
        : [...data.matches, saved]
      return sanitizeDraftLifecycle({ ...data, matches, competitionStates: reconcileSeasonCompletionMarkers(data.competitionStates ?? [], data.teams, matches, data.players) })
    }
    // The final Match and removal of its matching checkpoint share one
    // authoritative primary write. An unrelated draft is intentionally kept.
    let durability: DurableSaveResult
    let superseded = false
    try {
      durability = await persistLatest(() => {
        const current = snapshotRef.current.data
        validateReplacement(current)
        return withSavedMatch(current)
      }, () => finalizingDraftIds.current.has(saved.id), () => {
        const current = snapshotRef.current
        // Primary read-back succeeded, but intervening edits/deletions remain
        // authoritative. Their queued save must read those newest facts.
        if (replacementProblem(current.data)) {
          superseded = true
          finalizingDraftIds.current.delete(saved.id)
          return
        }
        const currentPrevious = current.data.matches.find(item => item.id === saved.id)
        publishSnapshot({ data: withSavedMatch(current.data), competitionRevisions: reviseChangedMatch(current.competitionRevisions, currentPrevious, saved), teamCatalogRevision: current.teamCatalogRevision })
      }, false)
    } catch (error) {
      finalizingDraftIds.current.delete(saved.id)
      if (draftEpoch.current === cancelledDraftEpoch) draftNeedsRetry.current = true
      throw error
    }
    // Upload remains optional; a queue/cloud failure cannot negate durable
    // primary success or the navigation that follows it.
    return superseded ? { ...durability, superseded: true as const } : durability
  }), [persistLatest, publishSnapshot])
  const saveDraftMatch = useCallback(function saveDraftMatch(match: Match) {
    if (!canWrite.current) return
    if (importing.current) { afterImport.current.push(() => saveDraftMatch(match)); return }
    if (finalizingDraftIds.current.has(match.id)) return
    const current = snapshotRef.current
    const unchanged = current.data.draftMatch && sameRawMatch(current.data.draftMatch, match)
    if (unchanged && !draftNeedsRetry.current) return
    draftNeedsRetry.current = false
    if (!unchanged) publishSnapshot({ ...current, data: { ...current.data, draftMatch: match } })
    if (draftTimer.current) clearTimeout(draftTimer.current)
    const epoch = ++draftEpoch.current
    unsaved.current = true
    draftTimer.current = setTimeout(() => {
      draftTimer.current = undefined
      void persistLatest(() => snapshotRef.current.data, () => draftEpoch.current === epoch, undefined, true, false).catch(() => { if (draftEpoch.current === epoch) draftNeedsRetry.current = true })
    }, 450)
  }, [persistLatest, publishSnapshot])
  const clearDraftMatch = useCallback(() => {
    update((prev) => ({ ...prev, draftMatch: undefined }))
  }, [update])
  const importAppState = useCallback(async (json: string) => {
    if (!canWrite.current) throw new Error('Local data is read-only.')
    if (importing.current) throw new Error('An import is already in progress. Please retry when it finishes.')
    importing.current = true
    let releaseImport!: () => void
    importBarrier.current = new Promise<void>(resolve => { releaseImport = resolve })
    try { await performAtomicImport(json, {
      prepare: value => reconcilePersistedState(reconcileTeamCatalog(prepareImportData(value))),
      preserveBackup: preservePreImportBackup,
      prior: () => snapshotRef.current.data,
      cancelDraft: () => { if (draftTimer.current) { clearTimeout(draftTimer.current); draftTimer.current = undefined } },
      invalidateDraft: () => { draftEpoch.current++ },
      nextPersistenceEpoch: () => ++persistenceEpoch.current,
      currentPersistenceEpoch: () => persistenceEpoch.current,
      enqueue: (next, valid) => persistenceQueue.current.enqueue(next, valid),
      invalidateDerived: clearGlobalRankingCache,
      replaceLive: prepared => {
        verifiedState.current = prepared
        unsaved.current = false
        setPersistenceStatus('saved')
        finalizingDraftIds.current.clear()
        publishSnapshot(reconcileRepositorySnapshot(snapshotRef.current, prepared))
      },
      sync: (prior, prepared) => { void SyncManager.queueStateChange(prior, prepared).then(() => SyncManager.syncNow()).catch(() => console.error('[Football Tracker sync] Imported state queued for sync.')) },
    }) } catch (error) {
      if (unsaved.current) setPersistenceStatus('error')
      throw error
    } finally {
      importing.current = false
      const pending = afterImport.current.splice(0)
      try { for (const mutation of pending) mutation() } finally { importBarrier.current = undefined; releaseImport() }
    }
  }, [publishSnapshot])

  const value = useMemo<StoreValue>(
    () => ({
      ...state,
      readOnly,
      recovery: readOnly ? { ...storageDiagnostic, retry: retryHydration } : undefined,
      competitionRevisions: snapshot.competitionRevisions,
      competitionCacheOwner,
      teamCatalogRevision: snapshot.teamCatalogRevision,
      persistenceStatus,
      retryPersistence,
      addTeam: (team) => {
        const id = team.id ?? crypto.randomUUID()
        update((prev) => ({ ...prev, teams: [...prev.teams, { ...team, id }] }), current => ({ competitionRevisions: current.competitionRevisions, teamCatalogRevision: current.teamCatalogRevision + 1 }))
        return id
      },
      updateTeam: (id, team) => update((prev) => ({ ...prev, teams: prev.teams.map((item) => item.id === id ? { ...item, ...team, id } : item) })),
      addPlayer: (player) => {
        const id = player.id ?? crypto.randomUUID()
        const teamIds = currentTeamIds(player)
        update((prev) => {
          assertRosterCapacity(prev.players, id, [], teamIds)
          return { ...prev, players: [...prev.players, { ...player, fullName: player.fullName ?? player.name, displayName: player.displayName ?? player.name, teamIds, teamId: teamIds[0] ?? '', id }] }
        })
        return id
      },
      updatePlayer: (id, player) => {
        update((prev) => ({
          ...prev,
          players: prev.players.map((p) => {
            if (p.id !== id) return p
            const previousIds = currentTeamIds(p)
            const teamIds = player.teamIds === undefined && player.teamId === undefined ? previousIds : currentTeamIds({ ...p, ...player })
            assertRosterCapacity(prev.players, id, previousIds, teamIds)
            return { ...p, ...player, teamIds, teamId: teamIds[0] ?? '', fullName: player.fullName ?? p.fullName ?? p.name, displayName: player.displayName ?? p.displayName ?? p.name }
          }),
        }))
      },
      importPlayers: (imports) => {
        update((prev) => ({ ...prev, players: applySquadImport(prev.players, imports, () => crypto.randomUUID()) }))
      },
      addMatch: (match) => {
        const id = match.id ?? crypto.randomUUID()
        const saved = recordNewMatch({ ...match, id })
        update((prev) => prev.matches.some(item => item.id === id) ? prev : ({ ...prev, matches: [...prev.matches, { ...saved }] }), current => ({ competitionRevisions: reviseChangedMatch(current.competitionRevisions, undefined, saved), teamCatalogRevision: current.teamCatalogRevision }))
        return id
      },
      saveMatchDurably,
      updateMatch: (id, match) => {
        const previous = snapshotRef.current.data.matches.find(item => item.id === id)
        if (previous) {
          const replacement = preserveRecordedAt(previous, { ...match, id })
          const safety = competitionMutationSafety(snapshotRef.current.data.matches, previous, replacement, currentStaticTeams(snapshotRef.current.data.teams), snapshotRef.current.data.players, snapshotRef.current.data.competitionStates?.find(state => state.kind === 'champions-draw' && state.season === previous.season))
          if (!safety.safe) throw new Error(safety.message)
        }
        update((prev) => {
          const previous = prev.matches.find(item => item.id === id)
          const replacement = previous ? preserveRecordedAt(previous, { ...match, id }) : { ...match, id }
          if (!previous || sameRawMatch(previous, replacement)) return prev
          clearGlobalRankingCache()
          const matches = prev.matches.map((item) => item.id === id ? replacement : item)
          return { ...prev, matches, competitionStates: reconcileSeasonCompletionMarkers(prev.competitionStates ?? [], prev.teams, matches, prev.players) }
        }, (current, prev, next) => ({ competitionRevisions: reviseChangedMatch(current.competitionRevisions, prev.matches.find(item => item.id === id), next.matches.find(item => item.id === id)), teamCatalogRevision: current.teamCatalogRevision }))
      },
      saveDraftMatch,
      clearDraftMatch,
      importAppState,
      deleteMatch: (id: string) => {
        const previous = snapshotRef.current.data.matches.find(item => item.id === id)
        if (previous) {
          const safety = competitionMutationSafety(snapshotRef.current.data.matches, previous, undefined, currentStaticTeams(snapshotRef.current.data.teams), snapshotRef.current.data.players, snapshotRef.current.data.competitionStates?.find(state => state.kind === 'champions-draw' && state.season === previous.season))
          if (!safety.safe) throw new Error(safety.message)
        }
        update((prev) => {
          if (!prev.matches.some(match => match.id === id)) return prev
          const matches = prev.matches.filter(match => match.id !== id)
          return { ...prev, matches, competitionStates: reconcileSeasonCompletionMarkers(prev.competitionStates ?? [], prev.teams, matches, prev.players), ...(prev.draftMatch?.id === id ? { draftMatch: undefined } : {}) }
        }, (current, prev) => ({ competitionRevisions: reviseChangedMatch(current.competitionRevisions, prev.matches.find(item => item.id === id), undefined), teamCatalogRevision: current.teamCatalogRevision }))
      },
      deleteAllMatches: () => {
        update((prev) => ({ ...prev, matches: [], draftMatch: undefined, competitionStates: [] }), (current, prev) => ({ competitionRevisions: reconcileCompetitionRevisions(current.competitionRevisions, prev.matches, []), teamCatalogRevision: current.teamCatalogRevision }))
      },
      setChampionsDraw: (season, teamIds) => {
        const draw: CompetitionState = { id: `champions:${season}`, season, kind: 'champions-draw', teamIds: [...teamIds] }
        update(prev => ({ ...prev, competitionStates: [...(prev.competitionStates ?? []).filter(item => item.id !== draw.id), draw] }))
      },
      completeSeason: (season) => {
        const completion: CompetitionState = { id: `complete:${season}`, season, kind: 'season-complete', teamIds: [] }
        update(prev => ({ ...prev, competitionStates: [...(prev.competitionStates ?? []).filter(item => item.id !== completion.id), completion] }))
      },
    }),
    [state, readOnly, storageDiagnostic, retryHydration, snapshot.competitionRevisions, snapshot.teamCatalogRevision, competitionCacheOwner, update, saveDraftMatch, clearDraftMatch, saveMatchDurably, importAppState, persistenceStatus, retryPersistence],
  )

  if (hydration === 'loading') return <BootstrapShell />
  if (hydration === 'error' || readOnly && !safeMode) return <StartupRecovery phase="Local Data Loading" {...storageDiagnostic} onRetry={retryHydration} onSafeMode={hydration === 'error' && safeMode ? undefined : () => {
    if (hydration === 'error') retryHydration()
  }} />

  return <StoreContext.Provider value={value}>{children}{persistenceStatus === 'error' && <div role="alert" className="fixed inset-x-3 bottom-24 z-50 mx-auto max-w-md rounded-xl border border-red-400/40 bg-zinc-900 p-4 text-sm text-white shadow-xl"><p>Save failed. Your latest changes are still open but have not been safely stored. Keep the app open and retry.</p><button type="button" className="mt-3 rounded-lg bg-white px-4 py-2 font-semibold text-black" onClick={() => { void retryPersistence() }}>Retry save</button></div>}</StoreContext.Provider>
}

export function useStore() {
  const ctx = useContext(StoreContext)
  if (!ctx) throw new Error('useStore must be used within StoreProvider')
  return ctx
}
