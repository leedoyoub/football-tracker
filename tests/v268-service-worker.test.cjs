const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { test } = require('node:test')

function worker(version = '2.8.1') {
  const handlers = new Map()
  const origin = 'https://example.test'
  const base = '/football-tracker/'
  const shell = base + 'index.html'
  const asset = base + 'assets/index-123.js'
  const current = 'football-tracker-' + version
  const responses = new Map([
    [base + 'app-release.json', () => Response.json({ version, assets: [asset.slice(base.length)] })],
    [shell, () => new Response(`<meta name="football-tracker-release" content="${version}"><script type="module" src="${asset}"></script>`)],
    [asset, () => new Response('application code', { headers: { 'Content-Type': 'text/javascript' } })],
    [base + 'manifest.json', () => Response.json({})],
    [base + 'favicon.svg', () => new Response('<svg/>')],
  ])
  const bins = new Map()
  let skipped = 0
  const cacheStorage = {
    keys: async () => [...bins.keys()],
    delete: async name => bins.delete(name),
    open: async name => {
      if (!bins.has(name)) bins.set(name, new Map())
      const bin = bins.get(name)
      return {
        async put(key, value) { bin.set(key, await value.text()) },
        match: async input => {
          const key = typeof input === 'string' ? input : new URL(input.url).pathname
          return bin.has(key) ? new Response(bin.get(key)) : undefined
        },
      }
    },
  }
  vm.runInNewContext(fs.readFileSync('public/sw.js', 'utf8'), {
    URL, Response, AbortController, setTimeout, clearTimeout,
    self: {
      location: new URL(`${origin}${base}sw.js?v=${version}`),
      addEventListener: (type, handler) => handlers.set(type, handler),
      skipWaiting: async () => { ++skipped },
      clients: { claim: async () => {} },
    },
    fetch: async input => responses.get(typeof input === 'string' ? input : new URL(input.url).pathname)?.() ?? new Response('unavailable', { status: 404 }),
    caches: cacheStorage,
  })
  const run = (type, request) => new Promise((resolve, reject) => {
    const keep = promise => promise.then(resolve, reject)
    handlers.get(type)({ request, waitUntil: keep, respondWith: keep })
  })
  return { bins, responses, run, current, shell, asset, base, origin, skipped: () => skipped }
}

test('a release caches its matching shell and required assets before activating', async () => {
  const sw = worker()
  assert.equal(sw.skipped(), 0)
  await sw.run('install')
  assert.equal(sw.skipped(), 1)
  assert.match(sw.bins.get(sw.current).get(sw.shell), /2\.8\.1/)
  assert.equal(sw.bins.get(sw.current).get(sw.asset), 'application code')
})

test('missing or mismatched releases never replace working offline caches', async () => {
  for (const failure of ['manifest version', 'shell asset', 'missing chunk']) {
    const sw = worker()
    sw.bins.set('football-tracker-2.8.0', new Map([[sw.shell, 'existing offline shell']]))
    sw.bins.set('unrelated-cache', new Map())
    if (failure === 'manifest version') sw.responses.set(sw.base + 'app-release.json', () => Response.json({ version: '2.7.1' }))
    if (failure === 'shell asset') sw.responses.set(sw.shell, () => new Response('<meta name="football-tracker-release" content="2.8.1"><script src="assets/missing.js"></script>'))
    if (failure === 'missing chunk') sw.responses.delete(sw.asset)
    await assert.rejects(sw.run('install'), /mismatch|unavailable/)
    assert.equal(sw.skipped(), 0)
    assert.deepEqual([...sw.bins.keys()], ['football-tracker-2.8.0', 'unrelated-cache'])
  }
})

test('navigation uses the network first and falls back to its complete installed shell', async () => {
  const sw = worker()
  await sw.run('install')
  const request = { method: 'GET', mode: 'navigate', url: sw.origin + sw.base }
  sw.responses.set(sw.base, () => new Response('current online document'))
  assert.equal(await (await sw.run('fetch', request)).text(), 'current online document')
  sw.responses.delete(sw.base)
  assert.match(await (await sw.run('fetch', request)).text(), /index-123.js/)
  assert.equal(sw.bins.get(sw.current).get(sw.asset), 'application code')
})

test('cache cleanup keeps the prior and pending releases and leaves other apps alone', async () => {
  const sw = worker()
  for (const name of ['football-tracker-2.7.1', 'other-app', 'football-tracker-other-feature', 'football-tracker-2.8.0']) sw.bins.set(name, new Map())
  await sw.run('install')
  sw.bins.set('football-tracker-2.8.2', new Map())
  await sw.run('activate')
  assert.deepEqual([...sw.bins.keys()], ['other-app', 'football-tracker-other-feature', 'football-tracker-2.8.0', sw.current, 'football-tracker-2.8.2'])
})
