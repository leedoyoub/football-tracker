import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BottomNav } from './components/BottomNav'
import { FloatingScrollToTop } from './components/FloatingScrollToTop'
import { hasPageScrollToTop, pageScrollScopeKey } from './components/scrollToTop'
import { HomeScreen } from './screens/HomeScreen'
import { MatchDetailScreen } from './screens/MatchDetailScreen'
import { NewMatchScreen } from './screens/NewMatchScreen'
import { NewPlayerScreen } from './screens/NewPlayerScreen'
import { EditPlayerScreen } from './screens/EditPlayerScreen'
import { EditMatchScreen } from './screens/EditMatchScreen'
import { PlayerDetailScreen } from './screens/PlayerDetailScreen'
import { PlayersScreen } from './screens/PlayersScreen'
import { StandingsScreen } from './screens/StandingsScreen'
import { ChemistryScreen } from './screens/ChemistryScreen'
import { ComparisonScreen } from './screens/ComparisonScreen'
import { TeamDetailScreen } from './screens/TeamDetailScreen'
import { TeamsScreen } from './screens/TeamsScreen'
import { DataManagementScreen } from './screens/DataManagementScreen'
import { SeasonRecapScreen } from './screens/SeasonRecapScreen'
import { SeasonHighlightScreen } from './screens/SeasonHighlightScreen'
import { CompetitionScreen } from './screens/CompetitionScreen'
import { RecordsScreen } from './screens/RecordsScreen'
import { RecordsLeaderboardScreen } from './screens/RecordsLeaderboardScreen'
import { PartnershipScreen } from './screens/PartnershipScreen'
import { LatestChangesScreen } from './screens/LatestChangesScreen'
import { ResultsScreen } from './screens/ResultsScreen'
import { GlobalRankingScreen } from './screens/GlobalRankingScreen'
import { AwardRaceScreen } from './screens/AwardRaceScreen'
import { SquadImportScreen } from './screens/SquadImportScreen'
import { useStore } from './store'
import type { CompetitionType, NavigationEntry, ScreenState, ScreenStateByView, Tab, View } from './types'
import { seasonsFromMatches } from './engine/stats'
import { useAuth } from './lib/auth'
import { isSupabaseConfigured } from './lib/supabase'
import { AuthEntryScreen } from './screens/AuthEntryScreen'
import { loadLastNavigationEntry, saveLastRoute } from './lib/lastRoute'
import { canUseApp, shouldRestoreLastRoute, startupScreen } from './lib/startup'
import { BootstrapShell, StartupRecovery, useStartupMode } from './components/StartupBoundary'
import { appContentOverflowClass } from './lib/routeLayout'
import { loadLocalModePreference, saveLocalModePreference } from './lib/localMode'
import { backFromTeamDetailEntries, changePlayerTab, closeTransientWorkflow, completeTransientWorkflowToBrowse, createNavigationEntry, enterTransientWorkflow, navigateBrowseEntry, popNavigationEntry, replaceNavigationEntry, resetNavigationEntries, updateCurrentScreenState } from './lib/navigation'
import { restoreScrollWhenReachable } from './lib/scrollRestoration'
import { flushScrollCheckpoints } from './lib/scrollCheckpoint'
import { resetCompetitionTypeScroll } from './lib/competitionTypeScroll'
import { resolvePlayerDestination } from './lib/playerNavigation'
import { resetCompetitionSeasonState } from './lib/competitionScreenState'
import { attachEdgeSwipeBack, hasEdgeBack, usesNativeEdgeBack } from './lib/edgeSwipeBack'
import { hasOAuthReturn } from './lib/oauthCallback'

export default function App() {
  const { user, loading, startupError, diagnostic, signInWithGoogle, retryStartup } = useAuth()
  const store = useStore()
  const { safeMode, resumeFromHome } = useStartupMode()
  const { matches, competitionStates = [] } = store
  function latestSeason() {
    const completedNextSeasons = competitionStates.filter(state => state.kind === 'season-complete').map(state => `Season ${Number(state.season.match(/\d+/)?.[0] ?? 1) + 1}`)
    return [...new Set([...seasonsFromMatches(matches), ...competitionStates.map(state => state.season), ...completedNextSeasons])].sort((a, b) => Number(b.match(/\d+/)?.[0] ?? 0) - Number(a.match(/\d+/)?.[0] ?? 0))[0] ?? 'Season 1'
  }
  const [season, setSeason] = useState(() => safeMode ? 'Season 1' : latestSeason())
  const [history, setHistory] = useState<NavigationEntry[]>([createNavigationEntry({ name: 'home' })])
  const [localOnly, setLocalOnly] = useState(loadLocalModePreference)
  const [explicitLocal, setExplicitLocal] = useState(false)
  const [routeRestored, setRouteRestored] = useState(false)
  const [routeFailure, setRouteFailure] = useState<number | null>(null)
  const oauthCallback = isSupabaseConfigured && !user && !explicitLocal && typeof window !== 'undefined' && hasOAuthReturn(window.location)
  const scrollRef = useRef<HTMLDivElement>(null)
  const restoreScroll = useRef(true)
  // A tab can navigate again before React replaces its outgoing DOM content.
  const pendingPlayerTabScroll = useRef<{ id: string; tab: ScreenStateByView['player']['tab']; top: number } | null>(null)
  const entry = history[history.length - 1]
  const view = entry.view
  const edgeBack = useRef<() => void>(() => {})
  const startup = useMemo(
    () => ({ authLoading: loading, authError: startupError, isSupabaseConfigured, hasUser: Boolean(user), localOnly, routeRestored, oauthCallback }),
    [loading, startupError, user, localOnly, routeRestored, oauthCallback],
  )

  // StoreProvider only renders App after its local repository is ready. Waiting
  // for a resolved auth state prevents an old route from racing an OAuth return.
  useEffect(() => {
    if (!shouldRestoreLastRoute(startup) || routeFailure !== null && !safeMode) return
    restoreScroll.current = true
    if (!safeMode) {
      const started = performance.now()
      let failed = false
      const restored = loadLastNavigationEntry(store, undefined, () => { failed = true })
      if (failed) { setRouteFailure(performance.now() - started); return }
      setHistory([restored])
    } else setHistory(resetNavigationEntries({ name: 'home' }))
    setRouteRestored(true)
  }, [startup, store, routeFailure, safeMode])

  useEffect(() => {
    if (safeMode || !routeRestored || !canUseApp(startup)) return
    saveLastRoute(view, store.draftMatch, undefined, entry.screenState)
  }, [safeMode, routeRestored, startup, view, entry.screenState, store.draftMatch])

  // Logging out must not leave a previously authenticated in-memory route ready
  // to reappear after the next sign-in. Persistent route state is cleared by
  // AuthProvider; this clears the current React navigation stack as well.
  useEffect(() => {
    if (loading || !isSupabaseConfigured || user || localOnly || !routeRestored) return
    restoreScroll.current = true
    setHistory(resetNavigationEntries({ name: 'home' }))
    setRouteRestored(false)
  }, [loading, user, localOnly, routeRestored])

  useEffect(() => {
    const refresh = () => setLocalOnly(loadLocalModePreference())
    window.addEventListener('football-tracker-local-mode', refresh)
    return () => window.removeEventListener('football-tracker-local-mode', refresh)
  }, [])

  useLayoutEffect(() => {
    if (!restoreScroll.current && !pendingPlayerTabScroll.current) return
    const container = scrollRef.current
    if (!container) return
    restoreScroll.current = false
    const pending = entry.view.name === 'player' && entry.screenState.name === 'player'
      ? { id: entry.view.id, tab: entry.screenState.tab, top: entry.scrollTop } : null
    pendingPlayerTabScroll.current = pending
    return restoreScrollWhenReachable(container, entry.scrollTop, undefined, undefined, undefined, {
      cancelOnUserInput: pending !== null,
      onSettled: () => { if (pendingPlayerTabScroll.current === pending) pendingPlayerTabScroll.current = null },
    })
  }, [entry, history])

  useLayoutEffect(() => { edgeBack.current = view.name === 'team' ? onTeamDetailBack : onBack })
  useLayoutEffect(() => {
    const container = scrollRef.current
    const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true
    if (!container || !routeRestored || !canUseApp(startup) || !hasEdgeBack(view) || usesNativeEdgeBack(navigator.userAgent, navigator.platform, navigator.maxTouchPoints, standalone)) return
    return attachEdgeSwipeBack(container, () => edgeBack.current())
  }, [view, routeRestored, startup])

  const tab: Tab = useMemo(() => {
    if (view.name === 'teams' || view.name === 'team' || view.name === 'import-squad' || view.name === 'new-match') {
      return 'teams'
    }
    if (view.name === 'players' || view.name === 'player' || view.name === 'new-player' || view.name === 'edit-player') {
      return 'players'
    }
    if (view.name === 'competition' || view.name === 'global-ranking' || view.name === 'award-race') return 'competition'
    if (view.name === 'records' || view.name === 'records-leaderboard' || view.name === 'partnership' || view.name === 'chemistry' || view.name === 'comparison') return 'records'
    return 'home'
  }, [view])

  function onTab(next: Tab) {
    flushScrollCheckpoints()
    restoreScroll.current = true
    if (next === 'home') setHistory(resetNavigationEntries({ name: 'home' }))
    if (next === 'teams') setHistory(resetNavigationEntries({ name: 'teams' }))
    if (next === 'players') setHistory(resetNavigationEntries({ name: 'players' }))
    if (next === 'competition') setHistory(resetNavigationEntries({ name: 'competition' }))
    if (next === 'records') setHistory(resetNavigationEntries({ name: 'records' }))
  }

  function onNavigate(next: View) {
    flushScrollCheckpoints()
    restoreScroll.current = true
    setHistory((prev) => {
      const current = prev[prev.length - 1]
      const pending = pendingPlayerTabScroll.current
      const scrollTop = current.view.name === 'player' && current.screenState.name === 'player' && pending?.id === current.view.id && pending.tab === current.screenState.tab ? pending.top : scrollRef.current?.scrollTop ?? 0
      if (next.name === 'new-match' || next.name === 'edit-match') return enterTransientWorkflow(prev, next, scrollTop)
      if (next.name === 'player') {
        const destination = resolvePlayerDestination(next, current.view, current.screenState, season, matches)
        return navigateBrowseEntry(prev, destination.view, scrollTop, destination.screenState)
      }
      return navigateBrowseEntry(prev, next, scrollTop)
    })
  }

  function onBack() {
    flushScrollCheckpoints()
    restoreScroll.current = true
    setHistory(popNavigationEntry)
  }

  function onTeamDetailBack() {
    flushScrollCheckpoints()
    restoreScroll.current = true
    setHistory(backFromTeamDetailEntries)
  }

  function onCloseTransientWorkflow() {
    flushScrollCheckpoints()
    restoreScroll.current = true
    setHistory(prev => closeTransientWorkflow(prev, { name: 'home' }))
  }

  function onCompleteTransientWorkflow(next: View) {
    flushScrollCheckpoints()
    restoreScroll.current = true
    setHistory(prev => closeTransientWorkflow(prev, next))
  }

  function onCompleteNewMatchWorkflow(next: View) {
    flushScrollCheckpoints()
    restoreScroll.current = true
    setHistory(prev => completeTransientWorkflowToBrowse(prev, next))
  }

  function onReplace(next: View) {
    flushScrollCheckpoints()
    restoreScroll.current = true
    setHistory(prev => replaceNavigationEntry(prev, next))
  }

  function onStateChange(next: ScreenState, patch?: Partial<ScreenState>) {
    if (next.name === 'player') flushScrollCheckpoints()
    setHistory(prev => {
      const active = prev[prev.length - 1]
      if (next.name === 'player' && active?.view.name === 'player' && active.screenState.name === 'player' && next.tab !== active.screenState.tab) {
        const pending = pendingPlayerTabScroll.current
        const outgoingTop = pending?.id === active.view.id && pending.tab === active.screenState.tab ? pending.top : scrollRef.current?.scrollTop ?? 0
        const changed = changePlayerTab(prev, next.tab, outgoingTop)
        const target = changed[changed.length - 1]
        restoreScroll.current = true
        pendingPlayerTabScroll.current = { id: active.view.id, tab: next.tab, top: target.scrollTop }
        return updateCurrentScreenState(changed, { ...next, tabScrollTop: (target.screenState as ScreenStateByView['player']).tabScrollTop })
      }
      if (!patch) return updateCurrentScreenState(prev, next)
      const current = prev[prev.length - 1]
      if (!current || current.screenState.name !== next.name) return prev
      if (Object.entries(patch).every(([key, value]) => Object.is((current.screenState as unknown as Record<string, unknown>)[key], value))) return prev
      return updateCurrentScreenState(prev, { ...current.screenState, ...patch } as ScreenState)
    })
  }

  function persistPlotScroll(left: number) {
    if (!routeRestored || loading || !canUseApp(startup)) return
    const current = history[history.length - 1]
    if (!current || current.view.name !== 'competition' || current.screenState.name !== 'competition') return
    saveLastRoute(current.view, store.draftMatch, undefined, { ...current.screenState, historyPlotScrollLeft: left })
  }

  function onCompetitionTypeChange(next: CompetitionType) {
    flushScrollCheckpoints()
    resetCompetitionTypeScroll(scrollRef.current)
    setHistory(prev => {
      const current = prev[prev.length - 1]
      if (!current || current.view.name !== 'competition') return prev
      const screenState = current.screenState as ScreenStateByView['competition']
      return updateCurrentScreenState(prev, { ...screenState, competitionType: next })
    })
  }

  function onBackToTeam(teamId: string) {
    flushScrollCheckpoints()
    restoreScroll.current = true
    setHistory(prev => navigateBrowseEntry(prev, { name: 'team', id: teamId }, scrollRef.current?.scrollTop ?? 0))
  }

  function dismissPlayerEdit(playerId: string) {
    flushScrollCheckpoints()
    restoreScroll.current = true
    setHistory(prev => {
      const previous = prev[prev.length - 2]?.view
      return previous?.name === 'player' && previous.id === playerId
        ? popNavigationEntry(prev)
        : resetNavigationEntries({ name: 'player', id: playerId })
    })
  }

  function continueLocally() {
    saveLocalModePreference()
    setExplicitLocal(true)
    setLocalOnly(true)
  }

  const screen = startupScreen(startup)
  if (screen === 'error') return <StartupRecovery phase="Authentication" code={diagnostic?.code} elapsed={diagnostic?.elapsed} onRetry={retryStartup} onSafeMode={safeMode ? undefined : () => {}} onLocalMode={continueLocally} />
  if (routeFailure !== null && !safeMode && !routeRestored) return <StartupRecovery phase="Screen Restoration" code="SAVED_ROUTE_FAILED" elapsed={routeFailure} onRetry={() => setRouteFailure(null)} onSafeMode={() => {}} />
  if (safeMode && (screen === 'auth-entry' || screen === 'loading' && !canUseApp(startup))) return <StartupRecovery onLocalMode={continueLocally}>
    <p className="mt-2 text-sm text-zinc-300">Choose local mode to view verified records from this device.</p>
  </StartupRecovery>
  if (screen === 'loading') return <BootstrapShell message={loading ? 'Checking sign-in…' : 'Opening your tracker…'} />
  if (screen === 'auth-entry') return <AuthEntryScreen onSignIn={() => { void signInWithGoogle() }} onContinue={continueLocally} />
  if (safeMode) return <StartupRecovery phase={store.recovery ? 'Local Data Loading' : undefined} code={store.recovery?.code} elapsed={store.recovery?.elapsed} onRetry={store.recovery?.retry}>
    <p className="mt-2 text-sm text-zinc-300">{matches.length} verified matches · {store.players.length} players · {store.teams.length} teams{store.draftMatch ? ' · Draft available' : ''}</p>
    <p className="mt-2 text-sm text-zinc-400">{store.readOnly ? 'A recovery copy is available. Editing is disabled while the primary data is unavailable.' : 'Editing and statistics are paused in Safe Mode.'}</p>
    {matches.length > 0 && <ul aria-label="Saved matches" className="mt-3 space-y-1 text-sm text-zinc-300">{matches.slice(-5).reverse().map(match => <li key={match.id}>
      {store.teams.find(team => team.id === match.homeTeamId)?.name ?? 'Home'} vs {store.teams.find(team => team.id === match.awayTeamId)?.name ?? 'Away'} · {typeof match.date === 'string' ? match.date : ''}
    </li>)}</ul>}
    {!store.readOnly && <button type="button" className="mt-3 w-full rounded-xl bg-white px-4 py-3 text-sm font-bold text-black" onClick={() => { setSeason(latestSeason()); resumeFromHome() }}>Open Home</button>}
  </StartupRecovery>

  return (
    <div className="min-h-[100dvh] bg-zinc-950">
      <div className="relative mx-auto flex h-[100dvh] max-w-md flex-col overflow-hidden bg-black text-white shadow-2xl">
        <div ref={scrollRef} className={`app-content no-scrollbar min-h-0 flex-1 ${appContentOverflowClass(view)}`}>
          {hasPageScrollToTop(view, entry.screenState) && <FloatingScrollToTop key={pageScrollScopeKey(view, entry.screenState)} distance={500} />}
          {view.name === 'home' && (
            <HomeScreen season={season} screenState={entry.screenState as ScreenStateByView['home']} onStateChange={onStateChange} onSeason={setSeason} onNavigate={onNavigate} />
          )}
          {view.name === 'latest-changes' && <LatestChangesScreen season={view.season ?? season} onNavigate={onNavigate} onBack={onBack} />}
          {view.name === 'competition' && <CompetitionScreen season={view.season ?? season} screenState={entry.screenState as ScreenStateByView['competition']} onStateChange={onStateChange} onCompetitionTypeChange={onCompetitionTypeChange} onSeason={(nextSeason) => { if (nextSeason === (view.season ?? season)) return; flushScrollCheckpoints(); setSeason(nextSeason); setHistory(previous => previous.map((item, index) => index === previous.length - 1 && item.view.name === 'competition' ? { ...item, scrollTop: 0, view: { ...item.view, season: nextSeason }, screenState: resetCompetitionSeasonState(item.screenState as ScreenStateByView['competition']) } : item)); resetCompetitionTypeScroll(scrollRef.current) }} onNavigate={onNavigate} onPersistPlotScroll={persistPlotScroll} />}
          {view.name === 'global-ranking' && <GlobalRankingScreen season={view.season ?? season} screenState={entry.screenState as ScreenStateByView['global-ranking']} onStateChange={onStateChange} onNavigate={onNavigate} onBack={onBack} />}
          {view.name === 'award-race' && <AwardRaceScreen screenState={entry.screenState as ScreenStateByView['award-race']} onStateChange={onStateChange} onNavigate={onNavigate} onBack={onBack} />}
          {view.name === 'results' && <ResultsScreen onNavigate={onNavigate} onBack={onBack} />}
          {view.name === 'records' && <RecordsScreen screenState={entry.screenState as ScreenStateByView['records']} onStateChange={onStateChange} onNavigate={onNavigate} />}
          {view.name === 'records-leaderboard' && <RecordsLeaderboardScreen screenState={entry.screenState as ScreenStateByView['records-leaderboard']} onStateChange={onStateChange} onNavigate={onNavigate} onBack={onBack} />}
          {view.name === 'partnership' && <PartnershipScreen view={view} onNavigate={onNavigate} onBack={onBack} />}
          {view.name === 'standings' && <StandingsScreen season={season} onNavigate={onNavigate} />}
          {view.name === 'season-recap' && <SeasonRecapScreen season={view.season} onNavigate={onNavigate} onBack={onBack} />}
          {view.name === 'season-highlight' && <SeasonHighlightScreen season={view.season} kind={view.kind} onNavigate={onNavigate} onBack={onBack} />}
          {view.name === 'chemistry' && <ChemistryScreen season={season} onNavigate={onNavigate} onBack={onBack} />}
          {view.name === 'comparison' && <ComparisonScreen season={(entry.screenState as ScreenStateByView['comparison']).season ?? view.season ?? season} screenState={entry.screenState as ScreenStateByView['comparison']} onStateChange={onStateChange} onNavigate={onNavigate} />}

          {view.name === 'teams' && <TeamsScreen season={season} onNavigate={onNavigate} />}
          {view.name === 'team' && <TeamDetailScreen teamId={view.id} season={season} screenState={entry.screenState as ScreenStateByView['team']} onStateChange={onStateChange} onNavigate={onNavigate} onBack={onTeamDetailBack} />}
          {view.name === 'import-squad' && <SquadImportScreen teamId={view.teamId} onBack={onBack} />}
          {view.name === 'players' && <PlayersScreen screenState={entry.screenState as ScreenStateByView['players']} onStateChange={onStateChange} onNavigate={onNavigate} />}

          {view.name === 'player' && (
            <PlayerDetailScreen playerId={view.id} season={view.season ?? season} screenState={entry.screenState as ScreenStateByView['player']} onStateChange={onStateChange} onNavigate={onNavigate} onBack={onBack} />
          )}
          {view.name === 'match' && <MatchDetailScreen matchId={view.id} screenState={entry.screenState as ScreenStateByView['match']} onStateChange={onStateChange} onNavigate={onNavigate} onBack={onBack} onBackToTeam={onBackToTeam} onReplace={onReplace} />}
          {view.name === 'edit-match' && <EditMatchScreen matchId={view.id} onReplace={onReplace} onBack={onCloseTransientWorkflow} onComplete={onCompleteTransientWorkflow} />}
          {view.name === 'new-match' && (
            <NewMatchScreen teamId={view.teamId} requestedSeason={view.season} competitionType={view.competitionType} resumeDraft={view.resumeDraft} onReplace={onReplace} onBack={onCloseTransientWorkflow} onComplete={onCompleteNewMatchWorkflow} />
          )}
          {view.name === 'new-player' && (
            <NewPlayerScreen teamId={view.teamId} onReplace={onReplace} onBack={onBack} />
          )}
          {view.name === 'edit-player' && <EditPlayerScreen playerId={view.id} onNavigate={onNavigate} onDone={dismissPlayerEdit} />}
          {view.name === 'data-management' && <DataManagementScreen onBack={onBack} onNavigate={onNavigate} screenState={entry.screenState as ScreenStateByView['data-management']} onStateChange={onStateChange} />}
          {/* Removed Reset demo data button */}
        </div>
        <BottomNav tab={tab} onChange={onTab} />
      </div>
    </div>
  )
}
