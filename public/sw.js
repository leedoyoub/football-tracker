const CACHE_PREFIX = 'football-tracker-';
const params = new URL(self.location.href).searchParams;
const version = params.get('v');
const repair = params.get('repair');
const CACHE_NAME = `${CACHE_PREFIX}${version}${repair ? `-repair-${repair}` : ''}`;
const BASE_PATH = '/football-tracker/';
const APP_SHELL = `${BASE_PATH}index.html`;
const RELEASE = `${BASE_PATH}app-release.json`;
const STATIC_ASSETS = ['favicon.svg', 'manifest.json'];
const releaseCache = /^football-tracker-\d+\.\d+\.\d+(?:-repair-[a-z0-9-]+)?$/;

async function fromNetwork(input, ms, consume = response => response) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await consume(await fetch(input, { cache: 'no-store', signal: controller.signal }));
  } finally { clearTimeout(timer); }
}

async function prepareRelease() {
  const manifest = await fromNetwork(RELEASE, 5000, response => {
    if (!response.ok) throw new Error('Release manifest unavailable');
    return response.json();
  });
  if (manifest.version !== version || !Array.isArray(manifest.assets) ||
      !manifest.assets.every(asset => typeof asset === 'string' && /^assets\/[\w.-]+\.(js|css)$/.test(asset)) ||
      !manifest.assets.some(asset => asset.endsWith('.js'))) {
    throw new Error('Release version mismatch');
  }
  const shell = await fromNetwork(APP_SHELL, 6000, async response => {
    if (!response.ok) throw new Error('Application document unavailable');
    const html = await response.clone().text();
    if (!html.includes(`name="football-tracker-release" content="${version}"`)) throw new Error('Application document version mismatch');
    const linked = [...html.matchAll(/(?:href|src)="(?:\/football-tracker\/)?(assets\/[\w.-]+\.(?:js|css))"/g)].map(([, asset]) => asset);
    if (!linked.some(asset => asset.endsWith('.js')) || linked.some(asset => !manifest.assets.includes(asset))) throw new Error('Application asset mismatch');
    return response;
  });
  const existing = (await caches.keys()).includes(CACHE_NAME);
  const cache = await caches.open(CACHE_NAME);
  // Keep the previous worker and offline cache active until all responses settle.
  const results = await Promise.allSettled([...STATIC_ASSETS, ...manifest.assets].map(asset => {
    const url = BASE_PATH + asset;
    return fromNetwork(url, 10000, response => {
      const type = response.headers.get('content-type') || '';
      if (!response.ok || (/\.(js|css)$/.test(asset) && !/javascript|ecmascript|text\/css/.test(type))) {
        throw new Error('Application asset unavailable');
      }
      return cache.put(url, response);
    });
  }));
  if (results.some(result => result.status === 'rejected')) {
    if (!existing) await caches.delete(CACHE_NAME);
    throw new Error('Application asset unavailable');
  }
  await cache.put(APP_SHELL, shell);
}

self.addEventListener('install', event => {
  event.waitUntil(prepareRelease().then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await self.clients.claim();
    const keys = await caches.keys();
    const position = keys.indexOf(CACHE_NAME);
    if (position < 0) return;
    // Keep one prior release for open clients and leave newer installations alone.
    const earlier = keys.slice(0, position).filter(key => key.startsWith(CACHE_PREFIX) && releaseCache.test(key));
    const previous = [...earlier].reverse().find(key => key.split('-')[2] !== version);
    await Promise.all(earlier.filter(key => key !== previous).map(key => caches.delete(key)));
  })().catch(() => {}));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE_PATH)) return;
  if (request.mode === 'navigate') {
    event.respondWith(fromNetwork(request, 4000, async response => {
      if (!response.ok) throw new Error('Navigation unavailable');
      await response.clone().arrayBuffer();
      return response;
    }).catch(async () => {
      const cache = await caches.open(CACHE_NAME);
      return await cache.match(APP_SHELL) || Response.error();
    }));
    return;
  }
  if (!url.pathname.startsWith(`${BASE_PATH}assets/`) && !STATIC_ASSETS.some(asset => BASE_PATH + asset === url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const current = await cache.match(request);
    if (current) return current;
    // An older open client can still request an exact hashed resource.
    const names = (await caches.keys()).filter(key => key.startsWith(CACHE_PREFIX) && releaseCache.test(key) && key !== CACHE_NAME);
    for (const name of names.reverse()) {
      const old = await (await caches.open(name)).match(request);
      if (old) return old;
    }
    return fetch(request);
  })());
});
