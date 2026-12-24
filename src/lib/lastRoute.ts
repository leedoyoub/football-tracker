import { POSITIONS, type AppState, type NavigationEntry, type ScreenState, type ScreenStateByView, type View } from '../types'
import { draftContext, isResumableDraft } from './draftLifecycle'
import { createNavigationEntry, defaultScreenState, normalizePlayerScreenState } from './navigation'
import { normalizeCompetitionScreenState } from './competitionScreenState'
import { rankTrendMetricOptions } from '../engine/playerRankTrend'
import { normalizePositionFilters, scopedPositionFamilyByPlayer } from '../engine/positionScope'
import { matchCompetitionType } from '../engine/competitionContext'
import { normalizeAwardRecordId } from '../engine/awardRecords'

/** Device-only UI state. It is deliberately never part of the sync queue. */
export const LAST_ROUTE_STORAGE_KEY = 'football-tracker-last-route'

const competitionTypes = ['league', 'cup', 'champions'] as const
const rankingMetrics = new Set(['rating', 'goals', 'assists', 'g+a', 'appearances', 'minutes', 'mom', 'goodMatches', 'goals/90', 'assists/90', 'g+a/90', 'sotAllowed', 'defenderGaPer90', 'cleanSheets', 'saves', 'goalkeeperGaPer90', 'goalsConceded', 'savePercentage'])
const positionFilters = new Set(['all', 'st-ss', 'lw-rw', 'cam', 'lm-rm', 'cm', 'cdm', 'lb-rb', 'fb', 'cb', 'gk'])

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function storage(): StorageLike | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    // Safari privacy modes can throw merely when accessing the property.
    return null
  }
}

/** New Match needs an explicit team to be a useful cold-start destination. */
export function restorableView(view: View, draftMatch?: AppState['draftMatch']): View {
  if (view.name !== 'new-match' || view.teamId) return view
  const context = draftContext(draftMatch)
  return context ? { name: 'new-match', ...context, ...(view.season ? { season: view.season } : {}) } : view
}

export function saveLastRoute(view: View, draftMatch?: AppState['draftMatch'], target = storage(), screenState?: ScreenState) {
  if (!target) return
  try {
    const restored = restorableView(view, draftMatch)
    const identity = restored.name === 'player' ? { name: 'player', id: restored.id } as View : restored
    const serialized = JSON.stringify(screenState ? { version: 2, view: identity, screenState } : identity)
    if (target.getItem(LAST_ROUTE_STORAGE_KEY) !== serialized) target.setItem(LAST_ROUTE_STORAGE_KEY, serialized)
  } catch {
    // Storage can be unavailable in private browsing; navigation must still work.
  }
}

export function clearLastRoute(target = storage()) {
  try { target?.removeItem(LAST_ROUTE_STORAGE_KEY) } catch { /* no-op */ }
}

export function validRestoredView(value: unknown, state: AppState): View | null {
  if (!value || typeof value !== 'object' || typeof (value as { name?: unknown }).name !== 'string') return null
  const view = value as View
  const hasTeam = (id: unknown) => typeof id === 'string' && state.teams.some(team => team.id === id)
  const hasPlayer = (id: unknown) => typeof id === 'string' && state.players.some(player => player.id === id)
  const hasMatch = (id: unknown) => typeof id === 'string' && state.matches.some(match => match.id === id)
  const hasSeason = (season: unknown) => typeof season === 'string' && (state.matches.some(match => match.season === season) || state.competitionStates?.some(item => item.season === season))
  const season = (value: unknown) => hasSeason(value) ? value as string : undefined
  const scope = (value: unknown) => competitionTypes.includes(value as typeof competitionTypes[number]) || value === 'all'

  switch (view.name) {
    case 'home': case 'results': case 'records': case 'standings': case 'chemistry': case 'teams': case 'players': case 'data-management':
      return { name: view.name }
    case 'competition':
      return { name: 'competition', ...(season(view.season) ? { season: season(view.season) } : {}), ...(competitionTypes.includes(view.competitionType as typeof competitionTypes[number]) ? { competitionType: view.competitionType } : {}) }
    case 'global-ranking':
      return { name: 'global-ranking', ...(season(view.season) ? { season: season(view.season) } : {}), ...(scope(view.competitionType) ? { competitionType: view.competitionType } : {}), ...(rankingMetrics.has(view.rankingMetric ?? '') ? { rankingMetric: view.rankingMetric } : {}), ...(hasTeam(view.teamId) ? { teamId: view.teamId } : {}) }
    case 'award-race':
      return { name: 'award-race', ...(season(view.season) ? { season: season(view.season) } : {}), ...(scope(view.competitionType) ? { competitionType: view.competitionType } : {}), ...(view.awardScope === 'first-half' || view.awardScope === 'second-half' ? { awardScope: view.awardScope, competitionType: 'league' } : {}) }
    case 'comparison':
      return { name: 'comparison', ...(hasPlayer(view.leftId) ? { leftId: view.leftId } : {}), ...(hasPlayer(view.rightId) ? { rightId: view.rightId } : {}), ...(season(view.season) ? { season: season(view.season) } : {}), ...(scope(view.competitionType) ? { competitionType: view.competitionType } : {}) }
    case 'records-leaderboard':
      return { name: 'records-leaderboard', category: ['player', 'team', 'combination'].includes(view.category) ? view.category : 'player', leaderboardId: typeof view.leaderboardId === 'string' && view.leaderboardId ? normalizeAwardRecordId(view.leaderboardId) : 'career-rating', ...(scope(view.competition) ? { competition: view.competition } : {}), ...(positionFilters.has(view.positionFilter ?? '') ? { positionFilter: view.positionFilter } : {}), positionFilters: normalizePositionFilters(view.positionFilters ?? view.positionFilter), seasonIds: Array.isArray(view.seasonIds) ? [...new Set(view.seasonIds.filter(hasSeason))] : [], teamIds: Array.isArray(view.teamIds) ? [...new Set(view.teamIds.filter(hasTeam))] : [], rankMode: view.rankMode === 'overall' ? 'overall' : 'filtered' }
    case 'partnership': {
      const playerIds = Array.isArray(view.playerIds) ? [...new Set(view.playerIds.filter(id => typeof id === 'string' && (hasPlayer(id) || state.matches.some(match => match.appearances.some(row => row.playerId === id)))))] : []
      if (playerIds.length < 2 || playerIds.length > 4) return { name: 'records' }
      return { name: 'partnership', playerIds, teamId: hasTeam(view.teamId) ? view.teamId : undefined,
        teamIds: Array.isArray(view.teamIds) ? view.teamIds.filter(hasTeam) : undefined, seasonIds: Array.isArray(view.seasonIds) ? view.seasonIds.filter(hasSeason) : undefined,
        competition: scope(view.competition) ? view.competition : undefined, recordId: typeof view.recordId === 'string' ? view.recordId : undefined }
    }
    case 'latest-changes':
      return { name: 'latest-changes', ...(season(view.season) ? { season: season(view.season) } : {}) }
    case 'season-highlight':
      return { name: 'season-highlight', season: season(view.season) ?? state.matches[0]?.season ?? 'Season 1', kind: view.kind === 'monthly' ? 'awards' : ['awards', 'review', 'news'].includes(view.kind) ? view.kind : 'review' }
    case 'season-recap':
      return typeof view.season === 'string' && view.season.length > 0 && state.matches.some(match => match.season === view.season) ? { name: 'season-recap', season: view.season } : null
    case 'team':
      return hasTeam(view.id) ? { name: 'team', id: view.id } : null
    case 'import-squad':
      return hasTeam(view.teamId) ? { name: 'import-squad', teamId: view.teamId } : null
    case 'player':
      return hasPlayer(view.id) || typeof view.id === 'string' && state.matches.some(match => match.appearances?.some(row => row.playerId === view.id)) ? { name: 'player', id: view.id } : null
    case 'edit-player':
      return hasPlayer(view.id) ? { name: 'edit-player', id: view.id } : null
    case 'match': case 'edit-match':
      return hasMatch(view.id) ? { name: view.name, id: view.id } : null
    case 'new-player':
      return view.teamId === undefined || hasTeam(view.teamId) ? { name: 'new-player', ...(view.teamId ? { teamId: view.teamId } : {}) } : null
    case 'new-match': {
      const context = isResumableDraft(state) ? draftContext(state.draftMatch) : undefined
      const teamId = view.teamId ?? context?.teamId
      const season = typeof view.season === 'string' ? view.season : context?.season
      const competitionType = view.competitionType ?? context?.competitionType
      return hasTeam(teamId) ? { name: 'new-match', teamId, ...(season ? { season } : {}), ...(competitionType ? { competitionType } : {}), ...(view.resumeDraft ? { resumeDraft: true } : {}) } : null
    }
    default:
      return null
  }
}

function restoredScreenState(view: View, value: unknown, state: AppState): ScreenState {
  const fallback = defaultScreenState(view)
  if (!value || typeof value !== 'object' || (value as { name?: unknown }).name !== view.name) return fallback
  const saved = value as Record<string, unknown>
  if (view.name === 'player') {
    const validSeason = typeof saved.season === 'string' && state.matches.some(match => match.season === saved.season)
    const season = validSeason ? saved.season as string : null
    const competition = competitionTypes.includes(saved.competition as typeof competitionTypes[number]) ? saved.competition as typeof competitionTypes[number] : 'all'
    const scoped = state.matches.filter(match => (!season || match.season === season) && (competition === 'all' || matchCompetitionType(match) === competition))
    const player = state.players.find(player => player.id === view.id)
    const family = (player && scoped.every(match => Array.isArray(match.appearances)) ? scopedPositionFamilyByPlayer([player], scoped, {}).get(view.id) : undefined) ?? player?.position
    const rankTrendMetric = rankTrendMetricOptions(family).find(option => option.value === saved.rankTrendMetric)?.value ?? 'rating'
    return normalizePlayerScreenState({ name: 'player', season, competition, rankTrendMetric, tab: saved.tab as ScreenStateByView['player']['tab'], tabScrollTop: saved.tabScrollTop as ScreenStateByView['player']['tabScrollTop'] })
  }
  const validScope = (scope: unknown) => scope === 'all' || competitionTypes.includes(scope as typeof competitionTypes[number])
  const validMetric = (metric: unknown) => typeof metric === 'string' && rankingMetrics.has(metric)
  const validPosition = (position: unknown) => typeof position === 'string' && positionFilters.has(position)
  const validSeason = (season: unknown) => typeof season === 'string' && state.matches.some(match => match.season === season)
  const seasonIds = (ids: unknown) => Array.isArray(ids) ? [...new Set(ids.filter(validSeason))] as string[] : []
  const teamIds = (ids: unknown) => Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === 'string' && state.teams.some(team => team.id === id)))] as string[] : []
  const positions = normalizePositionFilters(saved.positionFilters ?? saved.positionFilter)
  const rankingTeams = teamIds(Array.isArray(saved.teamIds) ? saved.teamIds : [saved.teamId])
  const leagueDay = (day: unknown) => Number.isInteger(day) && (day as number) >= 1 && (day as number) <= 30 ? day as number : null
  if (view.name === 'home') {
    const base = fallback as ScreenStateByView['home']
    return { ...base, leaderMetric: validMetric(saved.leaderMetric) ? saved.leaderMetric as typeof base.leaderMetric : base.leaderMetric, positionFilter: validPosition(saved.positionFilter) ? saved.positionFilter as typeof base.positionFilter : base.positionFilter }
  }
  if (view.name === 'competition') {
    const base = fallback as ScreenStateByView['competition']
    return normalizeCompetitionScreenState(saved, { ...base,
      competitionType: competitionTypes.includes(saved.competitionType as typeof competitionTypes[number]) ? saved.competitionType as typeof competitionTypes[number] : base.competitionType,
      rankingMetric: validMetric(saved.rankingMetric) ? saved.rankingMetric as typeof base.rankingMetric : base.rankingMetric,
      monthlyAwardBlock: null,
      championsAwardRound: null,
      historyMatchday: leagueDay(saved.historyMatchday), historyComparedTeamIds: teamIds(saved.historyComparedTeamIds),
    }, state.teams.map(team => team.id))
  }
  if (view.name === 'global-ranking') {
    const base = fallback as ScreenStateByView['global-ranking']
    const rankMode = saved.rankMode === 'filtered' || saved.rankMode === 'overall' ? saved.rankMode : base.rankMode
    return { ...base, metric: validMetric(saved.metric) ? saved.metric as typeof base.metric : base.metric, scope: validScope(saved.scope) ? saved.scope as typeof base.scope : base.scope, rankMode, positionFilter: validPosition(saved.positionFilter) ? saved.positionFilter as typeof base.positionFilter : base.positionFilter, teamId: rankingTeams[0] ?? null, positionFilters: positions, teamIds: rankingTeams }
  }
  if (view.name === 'award-race') {
    const base = fallback as ScreenStateByView['award-race']
    const awardScope = saved.awardScope === 'first-half' || saved.awardScope === 'second-half' ? saved.awardScope : base.awardScope
    return { ...base, ...(awardScope ? { awardScope } : {}), season: validSeason(saved.season) ? saved.season as string : base.season, scope: awardScope ? 'league' : validScope(saved.scope) ? saved.scope as typeof base.scope : base.scope, positionFilter: validPosition(saved.positionFilter) ? saved.positionFilter as typeof base.positionFilter : base.positionFilter, teamId: rankingTeams[0] ?? null, positionFilters: positions, teamIds: rankingTeams }
  }
  if (view.name === 'comparison') {
    const base = fallback as ScreenStateByView['comparison']
    const playerId = (id: unknown) => typeof id === 'string' && state.players.some(player => player.id === id) ? id : null
    return { ...base, leftId: playerId(saved.leftId), rightId: playerId(saved.rightId), season: validSeason(saved.season) ? saved.season as string : null, competition: validScope(saved.competition) ? saved.competition as typeof base.competition : base.competition, teamId: typeof saved.teamId === 'string' && state.teams.some(team => team.id === saved.teamId) ? saved.teamId : null }
  }
  if (view.name === 'records-leaderboard') {
    const base = fallback as ScreenStateByView['records-leaderboard']
    return { ...base, competition: validScope(saved.competition) ? saved.competition as typeof base.competition : base.competition, positionFilter: validPosition(saved.positionFilter) ? saved.positionFilter as typeof base.positionFilter : base.positionFilter, positionFilters: positions, filterSeasonIds: seasonIds(saved.filterSeasonIds), filterTeamIds: teamIds(saved.filterTeamIds), rankMode: saved.rankMode === 'overall' || saved.rankMode === 'filtered' ? saved.rankMode : base.rankMode }
  }
  if (view.name === 'records') {
    const base = fallback as ScreenStateByView['records']
    const category = String(saved.category)
    const savedSections = saved.sections && typeof saved.sections === 'object' ? saved.sections as Record<string, unknown> : {}
    const analytics = saved.analyticsFilters && typeof saved.analyticsFilters === 'object' ? saved.analyticsFilters as Record<string, unknown> : undefined
    return { ...base,
      category: category === 'insights' ? 'analytics' : category === 'awards' ? 'player' : ['index', 'hall', 'player', 'combination', 'team', 'history', 'analytics'].includes(category) ? category as typeof base.category : base.category,
      competition: validScope(saved.competition) ? saved.competition as typeof base.competition : base.competition,
      positionFilter: validPosition(saved.positionFilter) ? saved.positionFilter as typeof base.positionFilter : base.positionFilter,
      positionFilters: positions,
      filterSeasonIds: seasonIds(saved.filterSeasonIds), filterTeamIds: teamIds(saved.filterTeamIds),
      rankMode: saved.rankMode === 'overall' ? 'overall' : 'filtered',
      sections: {
        ...(saved.recordsMode === 'awards' || category === 'awards' ? { player: 'awards', team: 'trophies' } : {}),
        ...Object.fromEntries(['player', 'team', 'combination', 'hall'].flatMap(key => typeof savedSections[key] === 'string' ? [[key, savedSections[key]]] : [])),
      },
      ...(analytics ? { analyticsFilters: { seasonIds: seasonIds(analytics.seasonIds), teamIds: teamIds(analytics.teamIds), competition: validScope(analytics.competition) ? analytics.competition as typeof base.competition : 'all' } }
        : category === 'insights' && validScope(saved.competition) ? { analyticsFilters: { seasonIds: [], teamIds: [], competition: saved.competition as typeof base.competition } } : {}),
      partnerPlayerId: typeof saved.partnerPlayerId === 'string' ? saved.partnerPlayerId : undefined,
      careerPlayerId: typeof saved.careerPlayerId === 'string' ? saved.careerPlayerId : undefined,
      combinationPosition: ['attack', 'midfield', 'defence'].includes(saved.combinationPosition as string) ? saved.combinationPosition as typeof base.combinationPosition : base.combinationPosition,
      combinationPlayers: [2, 3, 4].includes(saved.combinationPlayers as number) ? saved.combinationPlayers as typeof base.combinationPlayers : base.combinationPlayers,
      combinationMetric: ['starts', 'minutes', 'ppg'].includes(saved.combinationMetric as string) ? saved.combinationMetric as typeof base.combinationMetric : base.combinationMetric,
      bestUnitId: typeof saved.bestUnitId === 'string' && saved.bestUnitId.startsWith('best-unit:') ? saved.bestUnitId : base.bestUnitId,
      recordsMode: saved.recordsMode === 'awards' ? 'awards' : 'performance',
      awardMetricId: typeof saved.awardMetricId === 'string' && /^(awards-|history-)/.test(saved.awardMetricId) ? normalizeAwardRecordId(saved.awardMetricId) : undefined,
      teamAwardKindsOpen: saved.teamAwardKindsOpen === true,
      historyPanel: saved.historyPanel === 'timeline' || saved.historyPanel === 'awards' ? saved.historyPanel : null,
      historySeason: validSeason(saved.historySeason) ? saved.historySeason as string : null,
      ...(validScope(saved.historyCompetition) ? { historyCompetition: saved.historyCompetition as typeof base.historyCompetition } : {}),
      historyBlock: null,
      historyAwardScope: ['first-half', 'second-half', 'league', 'cup', 'champions', 'season'].includes(String(saved.historyAwardScope)) ? saved.historyAwardScope as typeof base.historyAwardScope : typeof saved.historyBlock === 'number' ? saved.historyBlock > 5 ? 'second-half' : 'first-half' : base.historyAwardScope,
    }
  }
  if (view.name === 'team') {
    const base = fallback as ScreenStateByView['team']
    return { ...base,
      tab: ['overview', 'matches', 'players', 'history'].includes(saved.tab as string) ? saved.tab as typeof base.tab : base.tab,
      bestPlayersSeason: validSeason(saved.bestPlayersSeason) ? saved.bestPlayersSeason as string : null,
      bestPlayersCompetition: validScope(saved.bestPlayersCompetition) ? saved.bestPlayersCompetition as typeof base.bestPlayersCompetition : base.bestPlayersCompetition,
      bestPlayersMetric: validMetric(saved.bestPlayersMetric) ? saved.bestPlayersMetric as typeof base.bestPlayersMetric : base.bestPlayersMetric,
      matchesCompetition: validScope(saved.matchesCompetition) ? saved.matchesCompetition as typeof base.matchesCompetition : base.matchesCompetition,
      playersCompetition: validScope(saved.playersCompetition) ? saved.playersCompetition as typeof base.playersCompetition : base.playersCompetition,
      historyCompetition: validScope(saved.historyCompetition) ? saved.historyCompetition as typeof base.historyCompetition : base.historyCompetition,
      historyMenu: ['honors', 'records', 'best-xi'].includes(saved.historyMenu as string) ? saved.historyMenu as typeof base.historyMenu : base.historyMenu,
      historySeason: validSeason(saved.historySeason) ? saved.historySeason as string : null,
      historyRecordsMode: saved.historyRecordsMode === 'all-time' ? 'all-time' : 'season',
      historyExpandedRecords: Array.isArray(saved.historyExpandedRecords) ? [...new Set(saved.historyExpandedRecords.filter((key: unknown) => ['goals', 'assists', 'appearances', 'cleanSheets'].includes(key as string)))] as NonNullable<typeof base.historyExpandedRecords> : [],
      historyDisclosures: Array.isArray(saved.historyDisclosures) ? [...new Set(saved.historyDisclosures.filter((key: unknown) => typeof key === 'string' && key.length <= 500))] as string[] : [],
    }
  }
  if (view.name === 'match') return { name: 'match', tab: ['facts', 'lineup', 'ratings'].includes(saved.tab as string) ? saved.tab as ScreenStateByView['match']['tab'] : 'facts' }
  if (view.name === 'data-management') return { name: 'data-management', showIntegrity: saved.showIntegrity === true || saved.category === 'integrity' }
  if (view.name === 'players') {
    const filters = saved.filters && typeof saved.filters === 'object' ? saved.filters as Record<string, unknown> : {}
    const validTeams = Array.isArray(filters.teams) ? [...new Set(filters.teams.filter(id => id === '__no-team__' || typeof id === 'string' && state.teams.some(team => team.id === id)))] as string[] : []
    const positions = Array.isArray(filters.positions) ? [...new Set(filters.positions.filter(position => POSITIONS.includes(position)))] as ScreenStateByView['players']['filters']['positions'] : []
    return { name: 'players', search: typeof saved.search === 'string' ? saved.search : '', filters: { seasons: seasonIds(filters.seasons), teams: validTeams, positions } }
  }
  return fallback
}

export function loadLastNavigationEntry(state: AppState, target = storage(), onFailure?: () => void): NavigationEntry {
  if (!target) return createNavigationEntry({ name: 'home' })
  try {
    const raw = target.getItem(LAST_ROUTE_STORAGE_KEY)
    if (!raw) return createNavigationEntry({ name: 'home' })
    const parsed = JSON.parse(raw)
    const wrapped = parsed?.version === 2 && parsed.view && typeof parsed.view === 'object'
    const restored = validRestoredView(wrapped ? parsed.view : parsed, state) ?? { name: 'home' }
    const view: View = restored.name === 'records' && parsed.screenState?.category === 'integrity' ? { name: 'data-management' } : restored
    const screenState = restored.name === 'records' && view.name === 'data-management'
      ? { name: 'data-management' as const, showIntegrity: true }
      : restoredScreenState(view, wrapped ? parsed.screenState : null, state)
    return createNavigationEntry(view, screenState, screenState.name === 'player' ? screenState.tabScrollTop[screenState.tab] : 0)
  } catch {
    onFailure?.()
    return createNavigationEntry({ name: 'home' })
  }
}

export function loadLastRoute(state: AppState, target = storage()): View {
  return loadLastNavigationEntry(state, target).view
}
