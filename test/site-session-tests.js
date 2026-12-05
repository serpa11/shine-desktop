'use strict';

/**
 * The site's sign-in gate, and the session that goes with it.
 * Run with: node test/site-session-tests.js
 *
 * The site moved behind its own auth: `/` is the gate and `/shine.html` is
 * the app, and the app's model is no longer public - it wants the signed-in
 * session's access token as a bearer token. The desktop copy runs the app as
 * the top document rather than inside the gate's iframe, so two jobs fell to
 * SiteSession in desktop.js:
 *
 *   1. Crossing from the gate to the app (and back, when the session is gone).
 *      A mistake here is silent: the app simply never leaves the sign-in
 *      screen, or loads with no way to reach the model.
 *   2. Reading the session out of storage, refreshing it before it expires,
 *      and answering __shineGetToken - which shine.html reads off its parent,
 *      itself when the app is the top document.
 *
 * The module is lifted from desktop.js rather than copied, because a copy can
 * drift away from what actually ships. Everything it touches from the page -
 * location, localStorage, fetch, window, the poll timer - is supplied here.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'desktop', 'desktop.js'), 'utf8');

// The key the site derives for itself: sb-<first label of its auth host>-auth-token.
const AUTH_HOST = 'c--b2b536ef-a745-4dd2-a38d-204c7307f639-prod.lovable.cloud';
const STORAGE_KEY = `sb-${AUTH_HOST.split('.')[0]}-auth-token`;
const APP_PATH = '/shine.html';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

/* ------------------------------------------------------------------ */
/* Lift SiteSession out of desktop.js                                  */
/* ------------------------------------------------------------------ */

/**
 * Evaluates the real module against a fake page.
 *
 * `env` describes the page: protocol, host, pathname, what storage already
 * holds, and how fetch answers. Returns the module plus everything the test
 * needs to observe - where it navigated, what it fetched, which timers it set.
 */
function sessionModule(env = {}) {
  const start = SRC.indexOf('var SiteSession = (function () {');
  if (start < 0) throw new Error('SiteSession is not in desktop.js');

  const open = SRC.indexOf('{', start);
  let depth = 0;
  let close = -1;
  for (let i = open; i < SRC.length; i += 1) {
    if (SRC[i] === '{') depth += 1;
    else if (SRC[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) throw new Error('SiteSession has no closing brace');

  const block = `${SRC.slice(start, close + 1)})();`;

  const store = Object.assign({}, env.store);
  const navigations = [];
  const timers = [];
  const fetches = [];

  const location = {
    protocol: env.protocol || 'https:',
    host: env.host || 'aishine.lovable.app',
    pathname: env.pathname || '/',
    replace: (url) => navigations.push(url),
  };

  const localStorage = {
    getItem: (key) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null),
    setItem: (key, value) => {
      store[key] = String(value);
    },
  };

  const pageWindow = {};

  async function fakeFetch(url, init) {
    fetches.push({ url, init });
    if (env.onFetch) return env.onFetch(url, init);
    return { ok: false, json: async () => ({}) };
  }

  const build = new Function(
    'location',
    'localStorage',
    'fetch',
    'window',
    'setInterval',
    'clearInterval',
    `${block}\nreturn SiteSession;`
  );

  const SiteSession = build(
    location,
    localStorage,
    fakeFetch,
    pageWindow,
    (callback, ms) => {
      timers.push({ callback, ms, cleared: false });
      return timers.length;
    },
    (id) => {
      if (timers[id - 1]) timers[id - 1].cleared = true;
    }
  );

  return { SiteSession, location, navigations, store, timers, fetches, window: pageWindow };
}

function session(overrides) {
  return Object.assign(
    {
      access_token: 'token-live',
      refresh_token: 'refresh-live',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    },
    overrides || {}
  );
}

/* ------------------------------------------------------------------ */
/* 1. Only the deployed site routes at all                             */
/* ------------------------------------------------------------------ */

section('The gate and the app are only routed on the deployed site');

{
  const live = sessionModule({ pathname: '/' });
  check('the deployed host is recognised', live.SiteSession.live() === true);

  const elsewhere = sessionModule({ host: 'example.test', pathname: '/' });
  elsewhere.SiteSession.install();
  check('another host is left completely alone', elsewhere.navigations.length === 0);
  check('another host gets no token hook', elsewhere.window.__shineGetToken === undefined);

  const bundled = sessionModule({ protocol: 'file:', host: '', pathname: '/' });
  bundled.SiteSession.install();
  check('the bundled copy never routes', bundled.navigations.length === 0);
  check('the bundled copy gets no token hook', bundled.window.__shineGetToken === undefined);
}

/* ------------------------------------------------------------------ */
/* 2. Gate to app                                                      */
/* ------------------------------------------------------------------ */

section('A session on the gate crosses over to the app');

{
  // A returning user already has a session, so the gate should not be shown.
  const returning = sessionModule({ pathname: '/', store: { [STORAGE_KEY]: JSON.stringify(session()) } });
  returning.SiteSession.install();
  check('an existing session skips the gate', returning.navigations[0] === APP_PATH, returning.navigations.join(','));

  // A first run has nothing in storage and must wait on the sign-in screen.
  const firstRun = sessionModule({ pathname: '/' });
  firstRun.SiteSession.install();
  check('no session means the gate stays up', firstRun.navigations.length === 0);
  check('the gate is polled', firstRun.timers.length === 1 && firstRun.timers[0].ms === 500, JSON.stringify(firstRun.timers));

  // Signing in writes the session; the next tick should cross over.
  firstRun.store[STORAGE_KEY] = JSON.stringify(session());
  firstRun.timers[0].callback();
  check('signing in crosses over to the app', firstRun.navigations[0] === APP_PATH, firstRun.navigations.join(','));

  // A first run that never signs in gives up rather than polling forever.
  const abandoned = sessionModule({ pathname: '/' });
  abandoned.SiteSession.install();
  for (let i = 0; i < 601; i += 1) abandoned.timers[0].callback();
  check('the poll eventually stops', abandoned.timers[0].cleared === true);
  check('giving up does not navigate anywhere', abandoned.navigations.length === 0);
}

/* ------------------------------------------------------------------ */
/* 3. App to gate                                                      */
/* ------------------------------------------------------------------ */

section('The app without a session goes back to the gate');

{
  const noSession = sessionModule({ pathname: APP_PATH });
  noSession.SiteSession.install();
  check('the app sends an empty session back to the gate', noSession.navigations[0] === '/', noSession.navigations.join(','));

  const signedIn = sessionModule({ pathname: APP_PATH, store: { [STORAGE_KEY]: JSON.stringify(session()) } });
  signedIn.SiteSession.install();
  check('a signed-in app stays where it is', signedIn.navigations.length === 0);
  check(
    'shine.html can read the token off its parent',
    typeof signedIn.window.__shineGetToken === 'function'
  );
}

/* ------------------------------------------------------------------ */
/* 4. The token itself                                                 */
/* ------------------------------------------------------------------ */

section('The session is read, kept fresh and handed over');

// token() is async because it may have to renew first, so this group is one
// awaited block: CommonJS has no top-level await, and the summary has to run
// after it rather than racing ahead.
(async () => {
  // The exact key the site derives from its auth host. A change on either
  // side shows up here rather than as a 401 in a shipped build.
  const stored = sessionModule({ pathname: APP_PATH, store: { [STORAGE_KEY]: JSON.stringify(session()) } });
  const token = await stored.SiteSession.token();
  check('the site\'s own storage key is used', token === 'token-live', String(token));
  check('a live token needs no network call', stored.fetches.length === 0);

  // An access token lasts an hour; the page has to renew it without the
  // sign-in flow, because the sign-in flow is no longer loaded.
  const expired = sessionModule({
    pathname: APP_PATH,
    store: { [STORAGE_KEY]: JSON.stringify(session({ access_token: 'token-old', expires_at: Math.floor(Date.now() / 1000) - 60 })) },
    onFetch: async () => ({
      ok: true,
      json: async () => ({ access_token: 'token-new', refresh_token: 'refresh-new', expires_at: Math.floor(Date.now() / 1000) + 3600 }),
    }),
  });
  const renewed = await expired.SiteSession.token();
  check('an expired token is refreshed', renewed === 'token-new', String(renewed));
  check('the refresh goes to the site\'s own auth route', /\/auth\/v1\/token\?grant_type=refresh_token/.test(expired.fetches[0].url), expired.fetches[0].url);
  check('the refreshed session is written back for next time', JSON.parse(expired.store[STORAGE_KEY]).access_token === 'token-new');

  // A refresh that fails must surface as "no token" so the caller can send
  // the user back to sign in rather than forwarding a dead credential.
  const refused = sessionModule({
    pathname: APP_PATH,
    store: { [STORAGE_KEY]: JSON.stringify(session({ access_token: 'token-old', expires_at: Math.floor(Date.now() / 1000) - 60 })) },
    onFetch: async () => ({ ok: false, json: async () => ({}) }),
  });
  check('a refused refresh yields no token', (await refused.SiteSession.token()) === null);

  // Storage that cannot be read is a missing session, not a crash.
  const unreadable = sessionModule({ pathname: APP_PATH });
  unreadable.store[STORAGE_KEY] = 'not json';
  check('corrupt storage is treated as signed out', (await unreadable.SiteSession.token()) === null);

  /* ------------------------------------------------------------------ */

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.log(`failures:\n  - ${failures.join('\n  - ')}`);
    process.exit(1);
  }
})();
