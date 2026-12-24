require('./helpers/register-ts.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { launchBrowser } = require('./helpers/v267-browser.cjs')
const { performanceFixture } = require('./helpers/v255-fixture.cjs')
const { prepareImportData } = require('../src/lib/repository.ts')

const primary = 'football-tracker-v1'
const route = 'football-tracker-last-route'
const preference = 'football-tracker-local-mode'
const fixture = performanceFixture(2)
const small = { ...fixture, matches: fixture.matches.slice(0, 2) }
const home = "Boolean(document.querySelector('[data-home-section=recent-matches]'))"
const controlled = version => `navigator.serviceWorker.controller?.scriptURL.includes('v=${version}')`
const text = value => `document.body.innerText.includes(${JSON.stringify(value)})`
const diagnostic = code => `document.querySelector('textarea[aria-label="Startup diagnostics"]')?.value.includes('${code}')`
const click = (page, label) => page.evaluate(`[...document.querySelectorAll('button')].find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`)
const offline = (page, value) => page.command('Network.emulateNetworkConditions', { offline: value, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
const seed = (state, extra = '', local = true) => `if (location.protocol === 'http:' && !sessionStorage.getItem('v281-seeded')) {
  sessionStorage.setItem('v281-seeded', '1')
  ${local ? `localStorage.setItem('${preference}', 'true')` : ''}
  localStorage.setItem('${primary}', ${JSON.stringify(JSON.stringify(state))})
  ${extra}
}`
const bytesEqual = async (page, state = small) => assert.equal(await page.evaluate(`localStorage.getItem('${primary}') === ${JSON.stringify(JSON.stringify(state))}`), true)

function authFixture(mode) {
  return `
    const mode = ${JSON.stringify(mode)};
    const user = { id: 'fixture-user', aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2025-01-01' };
    const expired = { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_at: Math.floor(Date.now() / 1000) - 86400, user };
    const fetchOriginal = window.fetch.bind(window);
    const get = Storage.prototype.getItem;
    const isAuth = key => /^sb-.+-auth-token$/.test(key);
    let seeded = false;
    window.authRequests = 0;
    Storage.prototype.getItem = function (key) {
      if (mode !== 'callback' && !seeded && this === localStorage && isAuth(key)) {
        seeded = true;
        this.setItem(key, JSON.stringify(expired));
      }
      return get.call(this, key);
    };
    window.fetch = (input, init) => {
      const endpoint = new URL(input instanceof Request ? input.url : input, location.href);
      if (!endpoint.pathname.includes('/auth/v1/')) return fetchOriginal(input, init);
      window.authRequests++;
      if (mode === 'hang') return new Promise(() => {});
      const headers = { 'X-Supabase-Api-Version': '2024-01-01' };
      if (mode === 'invalid') return Promise.resolve(Response.json({ code: 'refresh_token_not_found', message: 'fixture-rejected' }, { status: 400, headers }));
      if (endpoint.pathname.endsWith('/user')) return Promise.resolve(Response.json(user, { headers }));
      return Promise.resolve(Response.json({ ...expired, access_token: 'fixture-new', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600 }, { headers }));
    };
    if (mode === 'callback') history.replaceState(null, '', '#access_token=fixture-callback&refresh_token=fixture-refresh&expires_in=3600&token_type=bearer');
  `
}

async function main() {
  const current = path.resolve(process.argv[2] || 'dist')
  const old = path.resolve(process.argv[3] || '.tmp-v281-baseline.log/dist')
  let root = current, missingChunk = false
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' }
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const relative = url.pathname.replace(/^\/football-tracker\/?/, '') || 'index.html'
    const target = path.resolve(root, relative)
    if (!target.startsWith(root + path.sep) || !fs.existsSync(target) || (missingChunk && /^assets\/.+\.js$/.test(relative))) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'Content-Type': mime[path.extname(target)], 'Cache-Control': 'no-store' })
    response.end(fs.readFileSync(target))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/football-tracker/`
  let browser
  const scenario = async (name, script, run, bypass = true) => {
    const page = await browser.page(script)
    try {
      await page.command('Network.setBypassServiceWorker', { bypass })
      await page.navigate(url)
      await run(page)
      console.log(name)
    } finally { await page.close() }
  }
  try {
    browser = await launchBrowser()
    await scenario('First launch and explicit local entry', '', async page => {
      await page.waitFor(`${home} || ${text('Continue without signing in')}`)
      if (await page.evaluate(text('Continue without signing in'))) await click(page, 'Continue without signing in')
      await page.waitFor(home)
      assert.equal(await page.evaluate(`localStorage.getItem('${primary}')`), null)
      assert.equal(await page.evaluate("indexedDB.databases().then(dbs => dbs.some(db => db.name === 'FootballTrackerDB'))"), false)
    })

    await scenario('Malformed route, Safe Mode, foreground return and large primary unchanged', seed(fixture, `localStorage.setItem('${route}', '{malformed')`), async page => {
      await page.waitFor(diagnostic('SAVED_ROUTE_FAILED'))
      await click(page, 'Retry Startup')
      await page.waitFor(diagnostic('SAVED_ROUTE_FAILED'))
      await click(page, 'Safe Mode')
      await page.waitFor(text(`${fixture.matches.length} verified matches`))
      assert.equal(await page.evaluate(`localStorage.getItem('${route}')`), '{malformed')
      await page.evaluate("window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true})); document.dispatchEvent(new Event('visibilitychange'))")
      await click(page, 'Open Home'); await page.waitFor(home)
      await bytesEqual(page, fixture)
    })

    await scenario('Unreadable localStorage/IndexedDB enter data recovery', `if(location.protocol === 'http:') {
      Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('test', 'SecurityError') } })
      indexedDB.open = () => { throw new DOMException('test', 'SecurityError') }
    }`, async page => {
      await page.waitFor(diagnostic('LOCAL_STORAGE_UNAVAILABLE'))
      await click(page, 'Emergency Backup')
      await page.waitFor(text('No verified backup is available.'))
    })

    await scenario('Hanging IndexedDB retries once, then in-place retry recovers', `if(location.protocol === 'http:') {
      window.realOpen = indexedDB.open.bind(indexedDB)
      window.opens = 0
      indexedDB.open = () => { window.opens++; return {} }
    }`, async page => {
      await page.waitFor(diagnostic('INDEXEDDB_TIMEOUT'))
      assert.equal(await page.evaluate('opens'), 2)
      await page.evaluate('indexedDB.open = realOpen')
      await click(page, 'Retry Startup')
      await page.waitFor(`${home} || ${text('Continue without signing in')}`)
    })

    await scenario('Corrupt primary with a recovery copy stays read-only', seed(small, `localStorage.setItem('${primary}-backup', localStorage.getItem('${primary}')); localStorage.setItem('${primary}','damaged')`), async page => {
      await page.waitFor(diagnostic('LOCAL_DATA_INVALID'))
      await click(page, 'Safe Mode')
      await page.waitFor(text('2 verified matches'))
      assert.equal(await page.evaluate(`localStorage.getItem('${primary}')`), 'damaged')
      assert.equal(await page.evaluate(text('Open Home')), false)
      await click(page, 'Emergency Backup')
      await page.waitFor(text('Download backup JSON'))
    })

    if (process.env.FT_AUTH_FIXTURE === '1') {
      for (const mode of ['refresh', 'invalid', 'callback', 'hang']) {
        await scenario(`Supabase SDK fixture: ${mode}`, seed(small, authFixture(mode), false), async page => {
          if (mode === 'hang') {
            await page.waitFor(diagnostic('AUTH_TIMEOUT'))
            assert.equal(await page.evaluate("document.querySelector('textarea').value.includes('fixture-')"), false)
            await page.evaluate("window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true})); document.dispatchEvent(new Event('visibilitychange'))")
            await page.waitFor(diagnostic('AUTH_TIMEOUT'))
            await click(page, 'Retry Startup'); await page.waitFor(diagnostic('AUTH_TIMEOUT'))
            await click(page, 'Safe Mode'); await click(page, 'Continue in local mode')
            await page.waitFor(text('2 verified matches'))
            await click(page, 'Open Home')
          } else if (mode === 'invalid') {
            await page.waitFor(`${text('Continue without signing in')} || ${diagnostic('AUTH_SESSION_FAILED')}`)
            if (await page.evaluate(text('Continue without signing in'))) await click(page, 'Continue without signing in')
            else await click(page, 'Continue in local mode')
          }
          await page.waitFor(home)
          assert.ok(await page.evaluate('authRequests > 0'))
          if (mode === 'callback') assert.equal(await page.evaluate('location.hash'), '')
          await bytesEqual(page)
        })
      }
    }

    missingChunk = true
    await scenario('Standalone backup while the main chunk is missing, then cache repair', seed(small), async page => {
      await page.waitFor(diagnostic('APP_MODULE_LOAD_FAILED'))
      await click(page, 'Emergency Backup')
      const json = await page.evaluate("fetch(document.querySelector('a[download]').href).then(response => response.text())")
      assert.deepEqual(prepareImportData(json).matches.map(match => match.id), small.matches.map(match => match.id))
      await page.evaluate("caches.open('external-static-cache').then(cache => cache.put('/fixture',new Response('untouched')))")
      missingChunk = false
      await click(page, 'Repair App Cache')
      await page.waitFor(home)
      await page.waitFor("navigator.serviceWorker.controller?.scriptURL.includes('repair=')")
      assert.equal(await page.evaluate("caches.has('external-static-cache')"), true)
      await bytesEqual(page)
    }, false)

    root = old
    await scenario('Existing v2.8.0 worker upgrades in place and v2.8.1 reopens offline', seed(small), async page => {
      await page.waitFor(home)
      await page.waitFor(controlled('2.8.0'))
      await page.reload(); await page.waitFor(home)
      await page.evaluate(`new Promise((resolve, reject) => {
        const request = indexedDB.open('FootballTrackerDB', 2)
        request.onupgradeneeded = () => {
          for (const store of ['data','sync_metadata']) if (!request.result.objectStoreNames.contains(store)) request.result.createObjectStore(store)
          if (!request.result.objectStoreNames.contains('sync_queue')) request.result.createObjectStore('sync_queue', {keyPath:'id'})
        }
        request.onerror = reject
        request.onsuccess = () => {
          const tx = request.result.transaction('data','readwrite')
          tx.objectStore('data').put(JSON.parse(localStorage.getItem('${primary}')), 'fixture-mirror')
          tx.oncomplete = () => { request.result.close(); resolve(true) }
          tx.onabort = reject
        }
      })`)
      root = current
      await page.reload(); await page.waitFor(controlled('2.8.1')); await page.waitFor(home)
      await bytesEqual(page)
      await offline(page, true)
      await page.reload(); await page.waitFor(home); await bytesEqual(page)
      assert.equal(await page.evaluate(controlled('2.8.1')), true)
      const mirrored = await page.evaluate(`new Promise((resolve, reject) => {
        const request = indexedDB.open('FootballTrackerDB')
        request.onerror = reject
        request.onsuccess = () => {
          const read = request.result.transaction('data').objectStore('data').get('fixture-mirror')
          read.onsuccess = () => { request.result.close(); resolve(read.result.matches.length) }
          read.onerror = reject
        }
      })`)
      assert.equal(mirrored, small.matches.length)
      const cached = await page.evaluate('caches.keys()')
      await page.evaluate(`localStorage.setItem('${route}', '{malformed')`)
      await page.reload(); await page.waitFor(diagnostic('SAVED_ROUTE_FAILED'))
      await click(page, 'Repair App Cache'); await page.waitFor(diagnostic('CACHE_RELEASE_UNREACHABLE'))
      assert.deepEqual(await page.evaluate('caches.keys()'), cached)
      await bytesEqual(page)
    }, false)
  } finally {
    if (browser) await browser.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
