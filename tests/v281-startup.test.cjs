require('./helpers/register-ts.cjs')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { LocalRepository } = require('../src/lib/repository.ts')
const { prepareImportData } = require('../src/lib/repository.ts')
const { emergencyBackups } = require('../src/lib/recoveryBackup.ts')
const { singleFlight, within, StartupTimeout, startupScreen } = require('../src/lib/startup.ts')

const key = 'football-tracker-v1'
const state = id => ({ teams: [], players: [], matches: [{ id, appearances: [], events: [] }] })
const memory = entries => ({ getItem: name => entries[name] ?? null, setItem: (name, value) => { entries[name] = value } })

test('a validated primary is read without opening or writing the IndexedDB mirror', async () => {
  const bytes = JSON.stringify(state('primary'))
  global.localStorage = memory({ [key]: bytes })
  let opens = 0
  global.indexedDB = { open: () => { opens++; return {} } }
  assert.equal((await LocalRepository.getAppState()).matches[0].id, 'primary')
  assert.equal(opens, 0)
  assert.equal(global.localStorage.getItem(key), bytes)
})

test('a blocked mirror cannot make an empty primary look like a fresh install', async () => {
  global.localStorage = memory({})
  global.indexedDB = { open: () => { const request = {}; queueMicrotask(() => request.onblocked()); return request } }
  await assert.rejects(() => LocalRepository.getAppState(), /storage/i)
})

test('recovery backups are import-compatible, distinguish copies and exclude session and debug fields', async () => {
  const current = { ...state('primary'), access_token: 'fake-session', matches: [{ ...state('primary').matches[0], debug: 'fake-private-debug' }] }
  global.localStorage = memory({ [key]: JSON.stringify(current), [`${key}-backup`]: JSON.stringify(state('backup')), 'football-tracker-data': JSON.stringify(state('legacy')) })
  global.indexedDB = { open() { throw Error('unavailable') } }
  const { backups, issues } = await emergencyBackups()
  assert.deepEqual(backups.map(item => item.source), ['primary', 'backup', 'legacy-1'])
  assert.deepEqual(backups.map(item => prepareImportData(item.json).matches[0].id), ['primary', 'backup', 'legacy'])
  assert.ok(backups.every(item => !item.json.includes('fake-')))
  assert.deepEqual(issues, [{ source: 'indexeddb', kind: 'unavailable' }])
  assert.equal(global.localStorage.getItem(key), JSON.stringify(current))
})

test('a timed-out auth attempt and a retry share work and a later operation gets a fresh result', async () => {
  let complete
  let launches = 0
  const start = singleFlight(() => { launches++; return new Promise(resolve => { complete = resolve }) })
  const overdue = within(start(), 5)
  const retry = within(start(), 1000)
  await assert.rejects(overdue, StartupTimeout)
  assert.equal(launches, 1)
  complete('first acknowledged result')
  assert.equal(await retry, 'first acknowledged result')
  const next = start()
  await Promise.resolve()
  complete('new result')
  assert.equal(await next, 'new result')
  assert.equal(launches, 2)
})

test('a verified local launch bypasses delayed or failed auth and a pending OAuth callback waits', () => {
  const local = { localOnly: true, routeRestored: true, isSupabaseConfigured: true, hasUser: false }
  assert.equal(startupScreen({ ...local, authLoading: true, authError: false }), 'app')
  assert.equal(startupScreen({ ...local, authLoading: false, authError: true }), 'app')
  assert.equal(startupScreen({ ...local, authLoading: true, authError: false, oauthCallback: true }), 'loading')
})
