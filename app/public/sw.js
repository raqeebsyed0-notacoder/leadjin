/**
 * LEADJIN service worker — offline shell only.
 *
 * Cache policy, in plain terms:
 *  - Precache: the app shell (/ and /index.html), the offline page (/offline.html),
 *    the manifest and the icons. These are static, non-personalised assets.
 *  - Navigations: network-first. A navigation response is NEVER stored, so an
 *    authenticated page (e.g. /dashboard) cannot be served from a cache after
 *    the session ends. Offline, the precached shell or /offline.html is served.
 *  - Same-origin static assets (hashed JS/CSS/fonts/images): cache-first.
 *  - /api/* and every non-GET request: the worker does not intercept them at
 *    all. The browser performs them and no response is written to a Cache.
 *
 * The worker therefore has no API cache and no HTML write path.
 */

const VERSION = 'l8.5';
const SHELL_CACHE = `leadjin-shell-${VERSION}`;
const OFFLINE_URL = '/offline.html';

// The only HTML documents in the cache: the public app shell and the offline page.
const SHELL_URLS = ['/', '/index.html'];
const STATIC_URLS = ['/manifest.json', '/icon.svg', '/icon-192.png', '/icon-512.png'];

const ASSET_PATTERN = /\.(?:js|mjs|css|woff2?|ttf|otf|png|svg|webp|ico)(?:[?#].*)?$/;

// ── Install: precache the shell and the offline page ────────────────────────
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);

      // The offline page first: if the shell cannot be cached (redirect, 404),
      // the app must still come back offline rather than fail to install.
      try {
        await cache.add(OFFLINE_URL);
      } catch (error) {
        console.error('[sw] offline page precache failed', error);
      }

      await Promise.all(
        [...SHELL_URLS, ...STATIC_URLS].map((url) =>
          cache.add(url).catch((error) => console.error('[sw] precache failed', url, error))
        )
      );

      await self.skipWaiting();
    })()
  );
});

// ── Activate: drop previous shell caches, take control ──────────────────────
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('leadjin-') && key !== SHELL_CACHE)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

// ── Fetch ───────────────────────────────────────────────────────────────────
self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Writes (POST/PUT/PATCH/DELETE) always go to the network. Never cache them.
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Cross-origin requests (CDN fonts, third-party APIs) are left to the browser.
  if (url.origin !== self.location.origin) return;

  // API responses are never cached and never intercepted. The app's data path
  // stays network-only, so an offline device cannot serve stale leads/contacts.
  if (url.pathname.startsWith('/api/')) return;

  // Document navigations: network-first, no write-back, offline fallback below.
  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request));
    return;
  }

  // Static assets: cache-first (hashed build filenames make staleness a build issue).
  if (ASSET_PATTERN.test(url.pathname)) {
    event.respondWith(cacheFirst(request));
    return;
  }

  // Any other same-origin request: network only, never cached.
});

// ── Strategies ──────────────────────────────────────────────────────────────

async function handleNavigation(request) {
  try {
    // Returned directly and deliberately not stored: navigation responses may
    // carry authenticated HTML, and the cache must never hold one.
    return await fetch(request);
  } catch (error) {
    const cachedShell = await caches.match(request);
    if (cachedShell) return cachedShell;

    const offlinePage = await caches.match(OFFLINE_URL);
    return (
      offlinePage ||
      new Response(offlineHtmlFallback(), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      })
    );
  }
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  await putIfCacheable(request, response);
  return response;
}

async function putIfCacheable(request, response) {
  if (!response || !response.ok) return;

  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('text/html')) return; // belt and braces: no HTML writes
  if (response.headers.has('set-cookie')) return; // no authenticated responses

  const cache = await caches.open(SHELL_CACHE);
  await cache.put(request, response.clone());
}

function offlineHtmlFallback() {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<title>LeadJin — Offline</title></head>' +
    '<body style="font-family:system-ui;background:#12141A;color:#ECEFF4;text-align:center;padding:2rem">' +
    '<h1>LeadJin</h1><p>You are offline. Reconnect to continue.</p></body></html>';
}