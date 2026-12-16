#!/usr/bin/env node
// Browser QA proof — validation prototype v2 (zero dependencies, raw CDP).
// Uses an already-installed Chromium/Chrome; downloads nothing.
// Auto-fixes: (1) authenticated proxy env (Chrome cannot do proxy auth, so a
// local relay adds Proxy-Authorization from env), (2) navigation failure is
// its own verdict, content checks are skipped, (3) wide browser discovery.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { diffReports, screenshotInfo } from './diff.mjs';

// Usage: check.mjs <url> [outDir] [--baseline <previous-report.json>]
//        [--submit-test]
// With --baseline the report gains a `baselineDiff` section (verdict
// movement, findings added/removed, page/timing/screenshot changes).
// With --submit-test the checker fills the first form with synthetic
// values and clicks its real submit button to prove the submit reaches
// the server. LOCALHOST ONLY: a non-local target is refused before any
// browser launch, a form action pointing off-machine is skipped, and
// during the submit phase every non-local request (JS fetch, redirect,
// navigation) is blocked at the network layer. Never use it to submit
// anything to a real site.
const argv = process.argv.slice(2);
let baselinePath = null;
let submitTest = false;
const positional = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--baseline') baselinePath = argv[++i] || null;
  else if (argv[i] === '--submit-test') submitTest = true;
  else positional.push(argv[i]);
}
const url = positional[0];
const outDir = positional[1] || 'out';
if (!url || (argv.includes('--baseline') && !baselinePath)) {
  console.error('usage: check.mjs <url> [outDir] [--baseline <previous-report.json>] [--submit-test]');
  process.exit(2);
}
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
if (submitTest) {
  let parsed = null;
  try { parsed = new URL(url); } catch {}
  if (!parsed || !LOCAL_HOSTS.includes(parsed.hostname) ||
      !['http:', 'https:'].includes(parsed.protocol)) {
    console.error(`check: --submit-test only runs against http(s)://localhost, 127.0.0.1 or ::1; refusing ${url}`);
    process.exit(2);
  }
}
// Read the baseline BEFORE anything overwrites it: the common re-run uses
// the same outDir, so report.json and screenshot.png are about to be
// replaced. The baseline screenshot is hashed now for the same reason.
let baseline = null, baselineScreenshot = null;
if (baselinePath) {
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
    baselineScreenshot = screenshotInfo(baseline, baselinePath);
  } catch (e) {
    console.error(`check: cannot read baseline ${baselinePath}: ${e.message}`);
    process.exit(2);
  }
}
mkdirSync(outDir, { recursive: true });

function emitReport(report) {
  if (baseline) {
    report.baselineDiff = diffReports(baseline, report, {
      oldScreenshot: baselineScreenshot,
      newScreenshot: screenshotInfo(report, join(outDir, 'report.json')),
    });
  }
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

function findChrome() {
  for (const env of ['CHROME_BIN', 'BROWSER_PATH', 'PUPPETEER_EXECUTABLE_PATH'])
    if (process.env[env] && existsSync(process.env[env])) return process.env[env];
  const fixed = [
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable', '/usr/bin/microsoft-edge', '/usr/bin/brave-browser',
    '/opt/google/chrome/chrome', '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const p of fixed) if (existsSync(p)) return p;
  for (const cacheRel of ['.cache/ms-playwright', '.cache/puppeteer']) {
    const cache = join(homedir(), cacheRel);
    if (!existsSync(cache)) continue;
    const walk = (dir, depth) => {
      if (depth > 4) return null;
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, name.name);
        if (name.isFile() && ['chrome', 'chrome-headless-shell', 'chromium', 'headless_shell'].includes(name.name)) return p;
        if (name.isDirectory()) { const r = walk(p, depth + 1); if (r) return r; }
      }
      return null;
    };
    const found = walk(cache, 0);
    if (found) return found;
  }
  return null;
}

// Local relay: Chrome -> 127.0.0.1 relay (no auth) -> upstream proxy (auth from env).
function startProxyRelay(upstream) {
  return new Promise(resolve => {
    const auth = upstream.username
      ? 'Proxy-Authorization: Basic ' + Buffer.from(
          `${decodeURIComponent(upstream.username)}:${decodeURIComponent(upstream.password)}`).toString('base64') + '\r\n'
      : '';
    const sockets = new Set();
    const dbg = (...a) => { if (process.env.QA_DEBUG) console.error('[relay]', ...a); };
    const server = net.createServer(client => {
      sockets.add(client);
      client.on('close', () => sockets.delete(client));
      // Buffer until the full request head arrives: acting on the first TCP
      // chunk loses any head bytes (or body) that arrive in later chunks
      // while the upstream connection is being opened, hanging the tunnel.
      // Found 2026-12-16 real-site run: Wikipedia subresources never loaded.
      let buf = Buffer.alloc(0);
      const onData = chunk => {
        buf = Buffer.concat([buf, chunk]);
        const headEnd = buf.indexOf('\r\n\r\n');
        if (headEnd === -1) return;
        client.removeListener('data', onData);
        client.pause();
        const head = buf.subarray(0, headEnd).toString('latin1');
        const rest = buf.subarray(headEnd + 4);
        const line = head.split('\r\n')[0];
        dbg('request', line);
        const up = net.connect(Number(upstream.port || 3128), upstream.hostname, () => {
          sockets.add(up);
          up.on('close', () => sockets.delete(up));
          if (line.startsWith('CONNECT ')) {
            const target = line.split(' ')[1];
            up.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}Proxy-Connection: keep-alive\r\n\r\n`);
            // Buffer the proxy response head too; tunnel bytes coalesced
            // into the same chunk after the head must reach the client.
            let rbuf = Buffer.alloc(0);
            const onResp = rchunk => {
              rbuf = Buffer.concat([rbuf, rchunk]);
              const rEnd = rbuf.indexOf('\r\n\r\n');
              if (rEnd === -1) return;
              up.removeListener('data', onResp);
              const status = rbuf.subarray(0, rEnd).toString('latin1').split('\r\n')[0];
              dbg('connect resp', target, status);
              if (/^HTTP\/1\.[01] 200/.test(status)) {
                client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                const extra = rbuf.subarray(rEnd + 4);
                if (extra.length) client.write(extra);
                if (rest.length) up.write(rest);
                up.pipe(client); client.pipe(up);
                client.resume();
              } else { client.write(rbuf); client.destroy(); up.destroy(); }
            };
            up.on('data', onResp);
          } else {
            // plain http: forward request head with auth header inserted
            const idx = head.indexOf('\r\n');
            up.write(head.slice(0, idx + 2) + auth + head.slice(idx + 2) + '\r\n\r\n');
            if (rest.length) up.write(rest);
            up.pipe(client); client.pipe(up);
            client.resume();
          }
        });
        up.on('error', e => { dbg('upstream error', line, e.code || e.message); client.destroy(); });
        client.on('error', () => up.destroy());
      };
      client.on('data', onData);
    });
    server.listen(0, '127.0.0.1', () => resolve({
      server, port: server.address().port,
      // server.close() alone leaves keep-alive tunnel sockets open, which
      // kept the checker process alive after the report (120s hang found
      // 2026-12-16). Destroy every tracked socket on shutdown.
      close: () => { for (const s of sockets) s.destroy(); server.close(); },
    }));
  });
}

const chromeBin = findChrome();
if (!chromeBin) {
  emitReport({ url, verdict: 'fail', checkedAt: new Date().toISOString(), screenshot: null, findings: [{ level: 'fail', check: 'browser', detail: 'No installed Chromium/Chrome/Edge found in system paths or Playwright/Puppeteer caches; nothing was downloaded. Install Chrome or set CHROME_BIN.' }] });
  process.exit(1);
}

const target = new URL(url);
const isLocal = LOCAL_HOSTS.includes(target.hostname);
const proxyEnv = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
let relay = null;
// Background-networking off: Chrome otherwise opens proxy tunnels to
// Google time/update/component services on every run (seen in relay debug
// 2026-12-16), wasting seconds and polluting network findings.
const chromeArgs = ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
  '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--disable-default-apps', '--no-first-run', '--mute-audio'];
if (process.env.QA_DISABLE_HTTP2) chromeArgs.push('--disable-http2');
if (proxyEnv && !isLocal) {
  try {
    relay = await startProxyRelay(new URL(proxyEnv));
    chromeArgs.push(`--proxy-server=http://127.0.0.1:${relay.port}`, '--proxy-bypass-list=localhost;127.0.0.1');
  } catch { /* fall through: direct attempt, nav verdict will say unreachable */ }
}

const t0 = Date.now();
const phase = name => { if (process.env.QA_DEBUG) console.error(`[phase ${Date.now() - t0}ms] ${name}`); };
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), 'qa-proof-'));
// If a TLS-intercepting proxy CA is advertised in env, trust it in a temp
// NSS db (Chrome ignores SSL_CERT_FILE) so external sites load with real
// verification instead of --ignore-certificate-errors.
let chromeEnv = process.env;
const caFile = process.env.SSL_CERT_FILE || process.env.NODE_EXTRA_CA_CERTS;
if (relay && caFile && existsSync(caFile)) {
  try {
    const { readFileSync, renameSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    const bundle = readFileSync(caFile, 'utf8');
    // Importing a 100+ cert bundle is one certutil call per cert and cost
    // seconds on every run (real-site run 2026-12-16). The db holds only
    // public CA certs, so cache it in tmpdir keyed by the bundle hash.
    const cacheHome = join(tmpdir(), 'qa-nss-' + createHash('sha256').update(bundle).digest('hex').slice(0, 16));
    if (!existsSync(join(cacheHome, '.pki/nssdb/cert9.db'))) {
      const tempHome = mkdtempSync(join(tmpdir(), 'qa-home-'));
      mkdirSync(join(tempHome, '.pki/nssdb'), { recursive: true });
      execFileSync('certutil', ['-d', `sql:${join(tempHome, '.pki/nssdb')}`, '-N', '--empty-password'], { stdio: 'ignore' });
      const pems = bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
      pems.forEach((pem, i) => {
        const f = join(tempHome, `ca-${i}.pem`);
        writeFileSync(f, pem);
        try {
          execFileSync('certutil', ['-d', `sql:${join(tempHome, '.pki/nssdb')}`, '-A', '-t', 'CT,C,C', '-n', `qa-ca-${i}`, '-i', f], { stdio: 'ignore' });
        } catch { /* duplicate/invalid entry: skip, others still import */ }
      });
      try { renameSync(tempHome, cacheHome); }
      catch { /* another run cached it first; use theirs */ }
    }
    chromeEnv = { ...process.env, HOME: cacheHome };
    phase('ca trust ready');
  } catch { /* certutil unavailable: nav verdict will report honestly */ }
}
const chrome = spawn(chromeBin, [
  ...chromeArgs,
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--window-size=1280,800', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'], env: chromeEnv });
// Keep a stderr tail + exit state so a browser that fails to start is
// reported as a JSON finding, not a stack trace (found 2026-12-16: under
// VM load Chrome needed >5s to start and 12/23 harness runs died here).
let chromeStderr = '', chromeExit = null;
chrome.stderr.on('data', d => { chromeStderr = (chromeStderr + d).slice(-2000); });
chrome.on('exit', (code, signal) => { chromeExit = { code, signal }; });

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getWsUrl() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (chromeExit) break;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const tabs = await res.json();
      const page = tabs.find(t => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(100);
  }
  throw new Error(`Browser did not start within 30s` +
    (chromeExit ? ` (exited code=${chromeExit.code} signal=${chromeExit.signal})` : '') +
    (chromeStderr.trim() ? `: ${chromeStderr.trim().split('\n').slice(-3).join(' | ')}` : ''));
}

const consoleErrors = [], networkFailures = [], badResponses = [];
// Submit-test tracking: only requests made after the submit click count,
// and non-local ones are blocked before they leave the machine.
let submitPhase = false;
const submitRequests = [], blockedExternalRequests = [];
let ws, msgId = 0;
const pending = new Map();
function send(method, params = {}, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    // No CDP call may hang forever (a hung call once stalled a run 60s+).
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP call timed out after ${timeoutMs}ms: ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

// process.exit() inside try skips finally, leaking the Chrome process on
// every run (found 2026-12-15 fixture expansion: leaked Chromes piled up
// and later runs hung). Use exitCode + a sentinel so finally always kills it.
const DONE = Symbol('done');
try {
  ws = new WebSocket(await getWsUrl());
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Fetch.requestPaused') {
      // Submit-phase safety net: local requests continue, everything else
      // (JS fetch to a real site, external redirect/navigation) is failed
      // inside the browser so nothing is ever submitted off-machine.
      const reqUrl = m.params.request.url;
      let host = '';
      try { host = new URL(reqUrl).hostname; } catch {}
      if (LOCAL_HOSTS.includes(host) || /^(data|blob|about):/.test(reqUrl)) {
        send('Fetch.continueRequest', { requestId: m.params.requestId }).catch(() => {});
      } else {
        blockedExternalRequests.push(reqUrl);
        send('Fetch.failRequest', { requestId: m.params.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
      }
      return;
    }
    if (submitPhase && m.method?.startsWith('Network.')) {
      const p = m.params;
      if (m.method === 'Network.requestWillBeSent') {
        const existing = submitRequests.find(r => r.requestId === p.requestId);
        if (existing) existing.redirectStatus = p.redirectResponse?.status ?? existing.redirectStatus;
        else submitRequests.push({
          requestId: p.requestId, url: p.request.url, method: p.request.method,
          postData: p.request.postData || '', type: p.type || '',
          responseStatus: null, redirectStatus: null, failed: null, finished: false,
        });
      } else {
        const r = submitRequests.find(x => x.requestId === p.requestId);
        if (r && m.method === 'Network.responseReceived') r.responseStatus = p.response.status;
        if (r && m.method === 'Network.loadingFailed') r.failed = p.errorText;
        if (r && m.method === 'Network.loadingFinished') r.finished = true;
      }
    }
    if (m.id && pending.has(m.id)) {
      const { resolve, reject, timer } = pending.get(m.id);
      pending.delete(m.id); clearTimeout(timer);
      m.error ? reject(new Error(m.error.message)) : resolve(m.result);
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push(m.params.args.map(a => a.value ?? a.description ?? '').join(' '));
    } else if (m.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || 'exception');
    } else if (process.env.QA_DEBUG && m.method?.startsWith('Network.')) {
      const p = m.params;
      console.error(`[net ${Date.now() - t0}ms] ${m.method} ${p.request?.url || p.response?.url || p.errorText || ''} ${p.response?.status || ''}`);
      if (m.method === 'Network.loadingFailed') networkFailures.push(p.errorText);
      if (m.method === 'Network.responseReceived' && p.response.status >= 400)
        badResponses.push(`${p.response.status} ${p.response.url}`);
    } else if (m.method === 'Network.loadingFailed') {
      networkFailures.push(m.params.errorText);
    } else if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
      badResponses.push(`${m.params.response.status} ${m.params.response.url}`);
    }
  };

  await send('Page.enable'); await send('Runtime.enable');
  await send('Network.enable'); await send('Log.enable');
  // Record JS submit handlers so a legitimate JS-only form (no action,
  // preventDefault handler) is not flagged form-action. Delegated
  // document/window submit handlers count for every form.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    window.__qaSubmitForms = new Set(); window.__qaSubmitDelegated = false;
    const orig = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, opts) {
      if (type === 'submit') {
        if (this instanceof HTMLFormElement) window.__qaSubmitForms.add(this);
        else if (this === document || this === window) window.__qaSubmitDelegated = true;
      }
      return orig.call(this, type, listener, opts);
    };
  })();` }).catch(() => {});
  phase('browser ready');
  const navStart = Date.now();
  const nav = await send('Page.navigate', { url });
  const navError = nav.errorText || null;
  let loadComplete = false;
  // innerText is 0 for pages that hide the body until fonts/JS run (W3C
  // home, real-site run 2026-12-16) even though the content is in the DOM.
  // Fall back to textContent minus script/style so such pages are judged
  // "content present but not visible", not "empty".
  const textLenExpr = `(() => {
    const it = (document.body?.innerText || '').trim().length;
    if (it >= 20 || !document.body) return it;
    const c = document.body.cloneNode(true);
    c.querySelectorAll('script,style,noscript,template').forEach(e => e.remove());
    return Math.max(it, (c.textContent || '').trim().length);
  })()`;

  // Wait for load (or give up) only when navigation itself did not fail.
  // Real sites may never reach readyState complete (hanging trackers /
  // subresources): cap the wait, and proceed once the DOM is interactive
  // with content after a grace period instead of burning the full cap.
  if (!navError) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        const r = await send('Runtime.evaluate', {
          expression: `({ rs: document.readyState, len: ${textLenExpr} })`,
          returnByValue: true });
        const { rs, len } = r.result.value || {};
        if (rs === 'complete') { loadComplete = true; break; }
        if (rs === 'interactive' && len >= 20 && Date.now() - navStart > 5000) break;
      } catch {}
      await sleep(150);
    }
    phase(`load wait done complete=${loadComplete}`);
    await sleep(800);
    // SPA late render: if the body is still nearly empty, keep polling for
    // content (up to +3.2s) before judging it empty. Pages that already
    // have content pay no extra wait; a truly empty page waits, then fails.
    const emptyDeadline = Date.now() + 3200;
    while (Date.now() < emptyDeadline) {
      let len = 0;
      try {
        const r = await send('Runtime.evaluate', {
          expression: textLenExpr, returnByValue: true });
        len = r.result.value || 0;
      } catch { break; }
      if (len >= 20) break;
      await sleep(250);
    }
  } else {
    await sleep(500);
  }

  // Screenshot can hang on a page whose subresources never finish; bound it
  // at 6s (was the generic 20s, twice per run = 40s of the 62s Wikipedia run).
  const shot = await send('Page.captureScreenshot', { format: 'png' }, 6000).catch(() => null);
  phase(`desktop screenshot ${shot ? 'ok' : 'failed'}`);
  const shotPath = join(outDir, 'screenshot.png');
  if (shot) writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));

  if (navError) {
    const report = {
      url, verdict: 'unreachable', checkedAt: new Date().toISOString(),
      durationMs: Date.now() - t0, browser: chromeBin, viaProxyRelay: !!relay,
      screenshot: shot ? shotPath : null,
      findings: [{ level: 'fail', check: 'navigation', detail: `Page did not load: ${navError}. Content checks skipped.` }],
      ...(submitTest ? { formSubmitTest: { attempted: false, reachedServer: false,
        skippedReason: 'page-unreachable', request: null, blockedExternalRequests: [] } } : {}),
    };
    emitReport(report);
    process.exitCode = 1;
    throw DONE;
  }

  const evalRes = await send('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const q = s => [...document.querySelectorAll(s)];
      return {
        title: document.title || '',
        metaDescription: document.querySelector('meta[name="description"]')?.content || '',
        h1: q('h1').length,
        brokenImages: q('img').filter(i => i.complete && i.naturalWidth === 0).map(i => i.src),
        emptyLinks: q('a').filter(a => !a.getAttribute('href') || a.getAttribute('href') === '#').length,
        forms: q('form').map(f => ({
          action: f.getAttribute('action') || '',
          method: (f.getAttribute('method') || 'get').toLowerCase(),
          inputs: f.querySelectorAll('input,textarea,select').length,
          unnamedInputs: [...f.querySelectorAll('input,textarea,select')].filter(i => !i.name).length,
          hasSubmit: !!f.querySelector('button[type="submit"],input[type="submit"],button:not([type])'),
          // Fields that block implicit (Enter-key) submission per HTML spec.
          blockingInputs: [...f.querySelectorAll('input')].filter(i =>
            ['text','search','url','tel','email','password','date','month','week','time','datetime-local','number']
              .includes((i.type || 'text').toLowerCase())).length,
          hasJsSubmit: !!f.onsubmit || !!window.__qaSubmitDelegated ||
            !!(window.__qaSubmitForms && window.__qaSubmitForms.has(f)),
        })),
        visibleTextLength: (document.body?.innerText || '').trim().length,
        bodyTextLength: ${textLenExpr},
        htmlLang: document.documentElement.lang || '',
        imagesNoAlt: q('img').filter(i => !i.hasAttribute('alt')).length,
        unlabeledInputs: q('input,textarea,select').filter(i => {
          const t = (i.type || '').toLowerCase();
          if (['hidden', 'submit', 'button', 'reset', 'image'].includes(t)) return false;
          if (i.getAttribute('aria-label') || i.getAttribute('aria-labelledby')) return false;
          if (i.closest('label')) return false;
          if (i.id && document.querySelector('label[for="' + CSS.escape(i.id) + '"]')) return false;
          return true;
        }).length,
        timing: (() => {
          const n = performance.getEntriesByType('navigation')[0];
          if (!n) return null;
          const res = performance.getEntriesByType('resource');
          const sum = k => res.reduce((s, r) => s + (r[k] || 0), 0);
          return {
            loadMs: Math.round(n.loadEventEnd || n.duration),
            responseMs: Math.round(n.responseEnd),
            decodedBytes: Math.round((n.decodedBodySize || 0) + sum('decodedBodySize')),
            transferBytes: Math.round((n.transferSize || 0) + sum('transferSize')),
            resources: res.length,
            protocol: n.nextHopProtocol || '',
          };
        })(),
      };
    })()`,
  });
  const page = evalRes.result.value;

  // Mobile screenshot (390x844) via emulation, then restore. Skip it when
  // the desktop shot already timed out: same hanging page, another 6s for
  // the same answer (Wikipedia run, 2026-12-16).
  let mobileShotPath = null;
  try {
    if (!shot) throw new Error('skipped: desktop screenshot failed');
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    const mshot = await send('Page.captureScreenshot', { format: 'png' }, 6000);
    mobileShotPath = join(outDir, 'screenshot-mobile.png');
    writeFileSync(mobileShotPath, Buffer.from(mshot.data, 'base64'));
    await send('Emulation.clearDeviceMetricsOverride');
  } catch {}

  const findings = [];
  const add = (level, check, detail) => findings.push({ level, check, detail });
  if (!page.title) add('warn', 'title', 'Missing <title>');
  if (!page.metaDescription) add('warn', 'meta-description', 'Missing meta description');
  if (page.h1 === 0) add('warn', 'h1', 'No <h1>');
  if (page.bodyTextLength < 20) add('fail', 'content', 'Page body is nearly empty');
  else if (page.visibleTextLength < 20)
    add('warn', 'content-hidden', 'Content is in the DOM but not visible (body hidden until fonts/JS run, or CSS hides it)');
  if (!shot) add('warn', 'screenshot', 'Desktop screenshot could not be captured within 6s');
  if (!mobileShotPath) add('warn', 'screenshot-mobile', 'Mobile screenshot could not be captured within 6s');
  for (const src of page.brokenImages) add('fail', 'broken-image', src);
  if (page.emptyLinks) add('warn', 'empty-links', `${page.emptyLinks} link(s) with empty/# href`);
  if (!page.htmlLang) add('warn', 'html-lang', 'Missing lang attribute on <html>');
  if (page.imagesNoAlt) add('warn', 'img-alt', `${page.imagesNoAlt} image(s) without alt attribute`);
  if (page.unlabeledInputs) add('warn', 'input-label', `${page.unlabeledInputs} input(s) without a label`);
  // Heuristic thresholds, to tune against the real-site run: a document
  // load over 2.5s or over 2 MB decoded is worth a warning, not a fail.
  if (page.timing?.loadMs > 2500)
    add('warn', 'slow-page', `Page load took ${page.timing.loadMs} ms (threshold 2500 ms)`);
  else if (!loadComplete)
    add('warn', 'slow-page', 'Page did not finish loading within the wait window (subresources still pending)');
  if (page.timing?.decodedBytes > 2_000_000)
    add('warn', 'page-weight', `Page weight ${(page.timing.decodedBytes / 1e6).toFixed(2)} MB decoded (threshold 2 MB)`);
  page.forms.forEach((f, i) => {
    if (!f.action && !f.hasJsSubmit) add('warn', 'form-action', `Form ${i + 1} has no action and no JS submit handler`);
    // No submit button is a fail only when Enter cannot submit either
    // (>1 blocking field). A single-field search form (Hacker News,
    // real-site run 2026-12-16) submits on Enter by design: warn for the
    // missing visible affordance, do not fail the page.
    if (!f.hasSubmit && f.blockingInputs > 1)
      add('fail', 'form-submit', `Form ${i + 1} has no submit button and Enter will not submit it (${f.blockingInputs} text-like fields)`);
    else if (!f.hasSubmit)
      add('warn', 'form-submit', `Form ${i + 1} has no submit button (Enter submits, but there is no visible submit control)`);
    if (f.unnamedInputs) add('warn', 'form-inputs', `Form ${i + 1}: ${f.unnamedInputs} input(s) without name (values will not be sent)`);
  });
  for (const e of consoleErrors) add('fail', 'console-error', String(e).slice(0, 300));
  for (const e of networkFailures) add('warn', 'network-failed', e);
  for (const e of badResponses) {
    // A missing favicon is cosmetic, not a broken page.
    if (/\/favicon\.ico(\?|$)/.test(e)) add('warn', 'favicon', e);
    else add('fail', 'http-error', e);
  }

  // Safe form-submit test (localhost only, guarded at startup). Runs last,
  // after screenshots and content findings, because a real submit
  // navigates away from the page being checked. Fills the first form with
  // synthetic values, clicks its real submit button (never requestSubmit,
  // which would hide a missing-button defect), and proves from network
  // events whether a request reached the server and what came back.
  let formSubmitTest = null;
  if (submitTest) {
    const st0 = Date.now();
    const consoleBefore = consoleErrors.length;
    formSubmitTest = { attempted: false, reachedServer: false, request: null,
      blockedExternalRequests, durationMs: 0 };
    try {
      const prepRes = await send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const form = document.querySelector('form');
          if (!form) return { hasForm: false, pageUrl: location.href };
          const submit = form.querySelector(
            'button[type="submit"],input[type="submit"],button:not([type])');
          const filled = []; let unnamedFilled = 0, skippedFileInputs = 0;
          const radioSeen = new Set();
          for (const el of form.querySelectorAll('input,textarea,select')) {
            if (el.disabled) continue;
            const type = (el.type || 'text').toLowerCase();
            if (['hidden', 'submit', 'button', 'reset', 'image'].includes(type)) continue;
            if (type === 'file') { skippedFileInputs++; continue; }
            if (type === 'checkbox') el.checked = true;
            else if (type === 'radio') {
              if (radioSeen.has(el.name)) continue;
              radioSeen.add(el.name); el.checked = true;
            } else if (el.tagName === 'SELECT') {
              const idx = [...el.options].findIndex(o => !o.disabled && o.value !== '');
              el.selectedIndex = idx >= 0 ? idx : 0;
            } else if (type === 'email' || /email/i.test(el.name || '')) el.value = 'qa-test@example.invalid';
            else if (type === 'url') el.value = 'https://example.invalid/qa-test';
            else if (type === 'tel') el.value = '+10000000000';
            else if (type === 'number' || type === 'range') el.value = '1';
            else if (type === 'date') el.value = '2026-01-01';
            else if (type === 'month') el.value = '2026-01';
            else if (type === 'week') el.value = '2026-W01';
            else if (type === 'time') el.value = '12:00';
            else if (type === 'datetime-local') el.value = '2026-01-01T12:00';
            else if (type === 'color') el.value = '#000000';
            else if (type === 'password') el.value = 'qa-test-password';
            else el.value = 'qa-test';
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            if (el.name) filled.push(el.name); else unnamedFilled++;
          }
          const invalidFields = form.noValidate ? [] :
            [...form.querySelectorAll('input:invalid,select:invalid,textarea:invalid')]
              .map(el => el.name || el.type || el.tagName.toLowerCase());
          return {
            hasForm: true, pageUrl: location.href,
            action: form.action, actionAttr: form.getAttribute('action') || '',
            method: (form.getAttribute('method') || 'get').toLowerCase(),
            hasSubmit: !!submit, submitDisabled: !!submit?.disabled,
            hasJsSubmit: !!form.onsubmit || !!window.__qaSubmitDelegated ||
              !!(window.__qaSubmitForms && window.__qaSubmitForms.has(form)),
            filledFields: [...new Set(filled)], unnamedFilled,
            skippedFileInputs, invalidFields,
          };
        })()`,
      });
      const prep = prepRes.result.value || { hasForm: false };
      Object.assign(formSubmitTest, {
        formAction: prep.action || null, formMethod: prep.method || null,
        filledFields: prep.filledFields || [], unnamedFilled: prep.unnamedFilled || 0,
        invalidFields: prep.invalidFields || [],
      });
      let actionHost = '';
      try { actionHost = new URL(prep.action).hostname; } catch {}
      if (!prep.hasForm) {
        formSubmitTest.skippedReason = 'no-form';
        add('warn', 'form-submit-test', 'Submit test skipped: page has no form');
      } else if (!prep.hasSubmit || prep.submitDisabled) {
        formSubmitTest.skippedReason = prep.hasSubmit ? 'submit-disabled' : 'no-submit-button';
        add('warn', 'form-submit-test',
          `Submit test skipped: form has ${prep.hasSubmit ? 'a disabled' : 'no'} submit button to click`);
      } else if (prep.actionAttr && !LOCAL_HOSTS.includes(actionHost)) {
        formSubmitTest.skippedReason = 'external-action';
        add('warn', 'form-submit-test',
          `Submit test skipped: form action points to non-local host ${actionHost}; submit test only runs against localhost`);
      } else {
        formSubmitTest.attempted = true;
        await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }).catch(() => {});
        submitPhase = true;
        // Schedule the click so this evaluate returns before any navigation
        // destroys the execution context.
        await send('Runtime.evaluate', {
          expression: `setTimeout(() => document.querySelector('form')
            ?.querySelector('button[type="submit"],input[type="submit"],button:not([type])')
            ?.click(), 30); true`,
          returnByValue: true,
        }).catch(() => {});
        // Only a local request can be the submission; a blocked external
        // request also shows up in submitRequests (as failed) and must not
        // be mistaken for a submit that reached nowhere.
        const localPrimary = () => submitRequests.find(r => {
          if (!['Document', 'XHR', 'Fetch'].includes(r.type)) return false;
          if (/\/favicon\.ico(\?|$)/.test(r.url)) return false;
          try { return LOCAL_HOSTS.includes(new URL(r.url).hostname); } catch { return false; }
        });
        let finalUrl = prep.pageUrl;
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline) {
          const primary = localPrimary();
          if (primary && (primary.responseStatus !== null || primary.failed)) {
            await sleep(700); // let navigation/final URL settle
            break;
          }
          if (!primary && blockedExternalRequests.length && Date.now() - st0 > 1500) break;
          if (!primary && Date.now() - st0 > 2500) break; // JS intercept / validation block
          try {
            const r = await send('Runtime.evaluate', {
              expression: 'location.href', returnByValue: true }, 2000);
            if (r.result.value) finalUrl = r.result.value;
          } catch {}
          await sleep(200);
        }
        try {
          const r = await send('Runtime.evaluate', {
            expression: 'location.href', returnByValue: true }, 2000);
          if (r.result.value) finalUrl = r.result.value;
        } catch {}
        submitPhase = false;
        await send('Fetch.disable').catch(() => {});

        const primary = localPrimary();
        formSubmitTest.finalUrl = finalUrl;
        formSubmitTest.navigated = finalUrl !== prep.pageUrl;
        formSubmitTest.consoleErrorsDuringSubmit = consoleErrors.length - consoleBefore;
        if (primary) {
          let payloadKeys = [];
          if (primary.postData) {
            try { payloadKeys = Object.keys(JSON.parse(primary.postData)); }
            catch {
              payloadKeys = [...primary.postData.matchAll(/name="([^"]+)"/g)].map(x => x[1]);
              if (!payloadKeys.length)
                payloadKeys = [...new URLSearchParams(primary.postData).keys()];
            }
          } else {
            try { payloadKeys = [...new URL(primary.url).searchParams.keys()]; } catch {}
          }
          payloadKeys = [...new Set(payloadKeys)];
          formSubmitTest.request = {
            method: primary.method, url: primary.url, type: primary.type,
            payloadKeys, responseStatus: primary.responseStatus,
            redirectStatus: primary.redirectStatus, failed: primary.failed,
          };
          formSubmitTest.reachedServer = primary.responseStatus !== null;
          const missingKeys = formSubmitTest.filledFields.filter(k => !payloadKeys.includes(k));
          formSubmitTest.missingPayloadFields = missingKeys;
          if (primary.failed || primary.responseStatus === null)
            add('fail', 'form-submit-test',
              `Submit request was sent to ${primary.url} but no response came back (${primary.failed || 'timeout'})`);
          else if (primary.responseStatus >= 400)
            add('fail', 'form-submit-test',
              `Submit reached the server (${primary.method} ${primary.url}) but it returned HTTP ${primary.responseStatus}`);
          else if (missingKeys.length)
            add('warn', 'form-submit-test',
              `Submit reached the server (HTTP ${primary.responseStatus}) but filled field(s) ${missingKeys.join(', ')} were not in the payload`);
        } else if (blockedExternalRequests.length) {
          add('warn', 'form-submit-test',
            `Submit tried to reach non-local URL(s) ${blockedExternalRequests.join(', ')}; blocked for safety, no request left this machine`);
        } else if (formSubmitTest.invalidFields.length) {
          add('warn', 'form-submit-test',
            `Submit click sent no request: browser validation blocked it (invalid field(s): ${formSubmitTest.invalidFields.join(', ')}) with synthetic test values; the server never saw it`);
        } else {
          add('warn', 'form-submit-test',
            'Submit click sent no network request (a JS handler may have intercepted it without sending anything)');
        }
      }
    } catch (e) {
      submitPhase = false;
      await send('Fetch.disable').catch(() => {});
      formSubmitTest.error = String(e?.message || e).slice(0, 300);
      add('warn', 'form-submit-test', `Submit test could not complete: ${formSubmitTest.error}`);
    }
    formSubmitTest.durationMs = Date.now() - st0;
  }

  const verdict = findings.some(f => f.level === 'fail') ? 'fail'
    : findings.length ? 'warn' : 'pass';
  const report = {
    url, verdict, checkedAt: new Date().toISOString(),
    durationMs: Date.now() - t0, browser: chromeBin, viaProxyRelay: !!relay,
    screenshot: shotPath, screenshotMobile: mobileShotPath, page, findings,
    ...(formSubmitTest ? { formSubmitTest } : {}),
  };
  emitReport(report);
  process.exitCode = verdict === 'fail' ? 1 : 0;
} catch (e) {
  if (e !== DONE) {
    // Infrastructure failure (browser start, CDP timeout, ...): still emit
    // the JSON verdict contract instead of a stack trace, so an agent
    // caller always gets a parseable result.
    const report = {
      url, verdict: 'fail', checkedAt: new Date().toISOString(),
      durationMs: Date.now() - t0, browser: chromeBin, viaProxyRelay: !!relay,
      screenshot: null,
      findings: [{ level: 'fail', check: 'browser',
        detail: `Checker could not complete: ${String(e?.message || e).slice(0, 500)}` }],
    };
    try { emitReport(report); } catch { console.log(JSON.stringify(report, null, 2)); }
    process.exitCode = 1;
  }
} finally {
  try { ws?.close(); } catch {}
  chrome.kill('SIGKILL');
  // Unref the child + its stderr pipe: Chrome grandchildren can inherit
  // the pipe and hold Node's event loop open after the report is printed
  // (2026-12-16 baseline test: infra-fail report printed, process hung
  // until the test runner's 90s kill).
  try { chrome.stderr?.unref(); chrome.unref(); } catch {}
  relay?.close();
}
