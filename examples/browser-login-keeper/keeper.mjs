#!/usr/bin/env node
// browser-login-keeper: answers Duo Universal Prompt in any standard Chrome / Chromium
// started with --remote-debugging-port using a 1Password passkey first (zero Duo Mobile
// API or HOTP invocations) and falls back to `duo passcode` when passkey is unavailable.
//
//   node keeper.mjs serve
//   node keeper.mjs status|check [site]|reset|pause [minutes]|resume
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CDP } from './cdp.mjs';
import { OnePassword } from './onepassword.mjs';
import { buildSites } from './sites.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const expandHome = p => (typeof p === 'string' && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
const parse = url => { try { return new URL(url); } catch { return null; } };

export const DEFAULTS = {
  // Standard Chrome / Chromium CDP endpoint: launch with --remote-debugging-port=9222.
  cdp: 'http://127.0.0.1:9222',
  listen: { host: '127.0.0.1', port: 3461 },
  // 'default' watches the browser's default context (single-profile Chrome/Chromium);
  // 'all' watches every open profile/context on that CDP port.
  browser_context: 'default',
  check_interval_minutes: 0,
  state_file: '~/.local/state/browser-login-keeper/state.json',
  hosts: {
    idp: null,
    duo: '^api-[a-z0-9-]+\\.duosecurity\\.com$',
  },
  // Optional Shibboleth IdP credential commands (argv arrays printing the value to stdout).
  login: {
    username_command: null,
    password_command: null,
  },
  duo: {
    command: ['duo', 'passcode'],
    prefer_passkey: true,
    passkey_item: '',
    passkey_timeout_seconds: 20,
    timeout_seconds: 120,
    max_passcodes: 2,
  },
  onepassword: {
    // Official 1Password Chrome Web Store extension ID.
    extension_id: 'aeblfdkhhhdcdjpifhhbdiojplfjncoa',
    probe_minutes: 10,
  },
  rate_limit: { max: 8, window_minutes: 15 },
  // Optional periodic session checks, e.g.:
  // [{ site: 'canvas', url: 'https://canvas.example.edu/', ok: { host: 'canvas.example.edu', not_path: '^/login' }, extension_fallback: true }]
  checks: [],
};

function merge(base, override) {
  if (Array.isArray(override) || typeof override !== 'object' || override === null) return override ?? base;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) out[key] = key in base ? merge(base[key], value) : value;
  return out;
}

export async function loadConfig(file = process.env.BROWSER_LOGIN_KEEPER_CONFIG ?? '~/.config/browser-login-keeper/config.json') {
  try { return merge(DEFAULTS, JSON.parse(await readFile(expandHome(file), 'utf8'))); }
  catch (error) { if (error.code === 'ENOENT') return DEFAULTS; throw error; }
}

function runCommand(argv, { timeoutMs = 20000 } = {}) {
  if (!Array.isArray(argv) || argv.length === 0) throw new Error('command not configured');
  const [command, ...args] = argv;
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error(`${command} failed`));
      else resolve(stdout);
    });
  });
}

class RateLimiter {
  constructor({ max, window_minutes: minutes }) { this.max = max; this.windowMs = minutes * 60000; this.hits = []; }
  take(kind) {
    const now = Date.now();
    this.hits = this.hits.filter(hit => now - hit.at < this.windowMs);
    if (this.hits.length >= this.max) throw new Error(`rate limit: ${this.hits.length} login steps in ${this.windowMs / 60000} min (${kind})`);
    this.hits.push({ kind, at: now });
  }
}

export class Keeper {
  constructor(config) {
    this.config = config;
    this.sites = buildSites(config);
    this.duoHost = new RegExp(config.hosts.duo);
    this.limiter = new RateLimiter(config.rate_limit);
    this.onePassword = new OnePassword(config);
    this.targets = new Map();
    this.hiddenTargets = new Set();
    this.escalatableTargets = new Set();
    this.defaultContextId = null;
    this.status = {};
    this.stopped = {};
    this.events = [];
    this.passkeyObservations = [];
    this.pausedUntil = 0;
    this.cdp = null;
    this.closing = false;
    this.#reconnectTimer = null;
  }

  #reconnectTimer;

  stop() {
    this.closing = true;
    if (this.#reconnectTimer) { clearTimeout(this.#reconnectTimer); this.#reconnectTimer = null; }
    this.cdp?.close();
  }

  log(scope, message) {
    const line = `${new Date().toISOString()} [${scope}] ${message}`;
    console.log(line);
    this.events.push(line);
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
  }

  urlOf(targetId) { return this.targets.get(targetId)?.url ?? ''; }
  isDuoUrl(url) { const u = parse(url); return !!u && this.duoHost.test(u.hostname); }
  isLoginUrl(u) {
    const h = this.config.hosts;
    return this.sites.some(site => site.matches(u)) || (!!h.idp && u.hostname === h.idp) || this.duoHost.test(u.hostname);
  }

  hasLoginCredentials() {
    return Array.isArray(this.config.login?.username_command) && Array.isArray(this.config.login?.password_command);
  }

  async readUsername() { return (await runCommand(this.config.login.username_command)).trim(); }
  async readPassword() { return (await runCommand(this.config.login.password_command)).replace(/\r?\n$/, ''); }

  async duoPasscode() {
    const out = await runCommand(this.config.duo.command);
    const code = out.trim().split(/\s+/).find(token => /^\d{6,8}$/.test(token));
    if (!code) throw new Error('duo passcode command did not return a 6-8 digit code');
    return code;
  }

  // ---- browser connection (100% standard Chrome DevTools Protocol) ----

  async run() {
    while (!this.closing) {
      try {
        await this.connect();
        await new Promise(resolve => { this.cdp.onclose = resolve; });
        if (!this.closing) this.log('cdp', 'browser connection closed');
      } catch (error) {
        if (!this.closing) this.log('cdp', `connect failed: ${error.message}`);
      }
      this.cdp = null;
      for (const id of this.targets.keys()) this.dropTarget(id);
      this.defaultContextId = null;
      if (this.closing) break;
      await new Promise(resolve => { this.#reconnectTimer = setTimeout(resolve, 10000); this.#reconnectTimer.unref(); });
    }
  }

  async connect() {
    const cdp = await CDP.connect(this.config.cdp);
    this.cdp = cdp;
    try {
      const { defaultBrowserContextId } = await cdp.send('Target.getBrowserContexts');
      this.defaultContextId = defaultBrowserContextId ?? null;
    } catch { this.defaultContextId = null; }
    cdp.on((method, params) => {
      if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') this.onTarget(params.targetInfo);
      else if (method === 'Target.targetDestroyed') this.dropTarget(params.targetId);
    });
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await cdp.send('Target.getTargets');
    for (const info of targetInfos) this.onTarget(info);
    this.log('cdp', `connected; watching ${this.targets.size} targets`);
  }

  contextAllowed(ctx) {
    if (this.config.browser_context === 'all' || !this.defaultContextId || !ctx) return true;
    return ctx === this.defaultContextId;
  }

  finishLogins(target, success, note) {
    for (const [name, entry] of target.loginSites ?? []) {
      if (this.status[name] === entry && entry.state === 'working') {
        this.status[name] = { state: success ? 'ok' : 'interrupted', at: new Date().toISOString(), note };
      }
    }
    if (target.loginSites?.size) this.saveState().catch(() => {});
    target.loginSites?.clear();
  }

  dropTarget(id) {
    const target = this.targets.get(id);
    if (target) this.finishLogins(target, false, 'tab closed before sign-in was confirmed');
    this.targets.delete(id);
    this.hiddenTargets.delete(id);
    this.escalatableTargets.delete(id);
  }

  onTarget(info) {
    if (info.type !== 'page' && info.type !== 'other') return;
    let target = this.targets.get(info.targetId);
    if (!target) {
      target = {
        id: info.targetId, type: info.type,
        hidden: this.hiddenTargets.has(info.targetId),
        canEscalate: this.escalatableTargets.has(info.targetId),
        url: '', ctx: info.browserContextId, returnUrl: null,
        busy: false, hits: new Map(), loginSites: new Map(),
      };
      this.targets.set(info.targetId, target);
    }
    if (target.url === info.url) return;
    target.url = info.url;
    target.ctx = info.browserContextId;
    const u = parse(info.url);
    if (!u || !/^https?:$/.test(u.protocol)) return;
    if (!this.isLoginUrl(u)) {
      this.finishLogins(target, true, 'signed in on ' + u.hostname);
      target.returnUrl = info.url;
      return;
    }
    this.schedule(target);
  }

  schedule(target) {
    if (target.busy || !this.cdp) return;
    const u = parse(target.url);
    const site = u && this.sites.find(s => s.matches(u));
    if (!site || (u.protocol !== 'https:' && !u.hostname.endsWith('.test'))) return;
    if (Date.now() < this.pausedUntil) return;
    this.pruneStopped();
    if (this.stopped[site.name]) {
      target.failed = true;
      return;
    }
    target.busy = true;
    const startUrl = target.url;
    setTimeout(async () => {
      if (this.targets.get(target.id) !== target) return;
      const outcome = await this.runJob(target, site).catch(() => null);
      target.busy = false;
      if (this.targets.get(target.id) !== target) return;
      if (target.url !== startUrl || outcome === 'submitted' || outcome === 'navigated') this.schedule(target);
    }, 1200);
  }

  async runJob(target, site) {
    if (!this.contextAllowed(target.ctx)) return null;
    const recent = (target.hits.get(site.name) ?? []).filter(at => Date.now() - at < 120000);
    target.hits.set(site.name, [...recent, Date.now()]);
    if (recent.length >= 3) {
      target.failed = true;
      this.record(site.name, { outcome: 'failed', note: 'same tab returned to this login step 3 times in 2 minutes' });
      return null;
    }
    let session;
    try {
      session = await this.cdp.attach(target.id);
      await session.send('Page.enable').catch(() => {});
      for (let i = 0; i < 30; i++) {
        const ready = await session.evaluate('document.readyState').catch(() => null);
        if (ready === 'complete' || (ready === 'interactive' && i > 6)) break;
        await sleep(500);
      }
      const url = parse(target.url);
      if (!url || !site.matches(url)) return null;
      const startUrl = target.url;
      const result = await site.run({ session, target, keeper: this, url, site });
      if (this.targets.get(target.id) !== target) return null;
      if (result.outcome === 'needs-tab') {
        target.needsTab = true;
        return result.outcome;
      }
      if (result.outcome === 'failed') target.failed = true;
      this.record(site.name, result);
      if (['submitted', 'navigated'].includes(result.outcome)) {
        target.loginSites.set(site.name, this.status[site.name]);
        const landed = parse(target.url);
        if (landed && /^https?:$/.test(landed.protocol) && !this.isLoginUrl(landed)) {
          this.finishLogins(target, true, 'signed in on ' + landed.hostname);
        }
        for (let i = 0; i < 50 && this.targets.get(target.id)?.url === startUrl; i++) await sleep(500);
        await sleep(1500);
      }
      return result.outcome;
    } catch (error) {
      if (this.targets.get(target.id) !== target) return null;
      target.failed = true;
      this.record(site.name, { outcome: 'error', note: error.message });
      return 'error';
    } finally {
      await session?.detach();
    }
  }

  record(name, { outcome, note, stop }) {
    if (outcome === 'skip') return;
    const state = { submitted: 'working', navigated: 'working', done: 'ok', ok: 'ok' }[outcome] ?? 'failed';
    this.status[name] = { state, at: new Date().toISOString(), note: note ?? outcome };
    this.log(name, `${outcome}${note ? `: ${note}` : ''}`);
    if (stop) this.stopped[name] = { until: Date.now() + 6 * 3600000, reason: note };
    this.saveState().catch(() => {});
  }

  recordPasskeyObservation(result) {
    this.passkeyObservations.push({ at: new Date().toISOString(), ...result });
    if (this.passkeyObservations.length > 10) this.passkeyObservations.shift();
    this.log('passkey', result.clicked
      ? `confirmed via "${result.clicked}" (${result.method ?? 'mouse'})`
      : `no 1Password confirm button (frames: ${result.frames.length}, labels: ${result.seen.join(' | ') || 'none'})`);
  }

  async saveState() {
    const file = expandHome(this.config.state_file);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(this.snapshot(), null, 2), { mode: 0o600 });
  }

  async loadState() {
    let saved;
    try { saved = JSON.parse(await readFile(expandHome(this.config.state_file), 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') this.log('state', `cannot read saved state: ${error.message}`);
      return;
    }
    for (const [name, { until, reason }] of Object.entries(saved.stopped ?? {})) {
      if (until > Date.now()) this.stopped[name] = { until, reason };
    }
    const pausedUntil = Date.parse(saved.pausedUntil ?? '');
    if (pausedUntil > Date.now()) this.pausedUntil = pausedUntil;
  }

  pruneStopped() {
    for (const [name, stop] of Object.entries(this.stopped)) if (Date.now() >= stop.until) delete this.stopped[name];
  }

  snapshot() {
    this.pruneStopped();
    return {
      connected: !!this.cdp,
      pausedUntil: this.pausedUntil ? new Date(this.pausedUntil).toISOString() : null,
      sites: this.status,
      stopped: Object.fromEntries(Object.entries(this.stopped).map(([name, stop]) => [name, { ...stop, untilIso: new Date(stop.until).toISOString() }])),
      onePassword: this.onePassword.summary(),
      passkeyObservations: this.passkeyObservations,
      recent: this.events.slice(-40),
    };
  }

  // ---- 1Password state ----

  async onePasswordUnlocked(ctx) {
    const op = this.onePassword;
    if (Date.now() - op.checkedAt < 120000) return op.state === 'unlocked';
    const context = ctx ?? this.defaultContextId;
    return await op.probe(this.cdp, context).catch(() => 'unknown') === 'unlocked';
  }

  // ---- proactive checks ----

  async check(only = null) {
    if (!this.cdp) throw new Error('browser not connected');
    const results = {};
    for (const check of this.config.checks.filter(c => !only || c.site === only)) {
      try {
        results[check.site] = await this.runCheck(check);
      } catch (error) {
        this.record(check.site, { outcome: 'failed', note: error.message });
        results[check.site] = 'failed';
      }
    }
    return results;
  }

  async runCheck(check) {
    const cdp = this.cdp;
    for (const hidden of [true, false]) {
      const options = { url: check.url, background: true };
      if (this.defaultContextId) options.browserContextId = this.defaultContextId;
      if (hidden) options.hidden = true;
      let targetId;
      try {
        ({ targetId } = await cdp.send('Target.createTarget', options));
      } catch (error) {
        if (hidden) continue;
        throw error;
      }
      if (hidden) this.hiddenTargets.add(targetId);
      const canEscalate = hidden && check.extension_fallback !== false;
      if (canEscalate) this.escalatableTargets.add(targetId);
      try {
        const target = this.targets.get(targetId);
        if (target) {
          target.hidden = hidden;
          target.canEscalate = canEscalate;
        }
        const outcome = await this.waitForCheck(check, targetId);
        if (outcome === 'needs-tab' && canEscalate) {
          this.targets.get(targetId)?.loginSites?.clear();
          continue;
        }
        return outcome;
      } finally {
        await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
        this.dropTarget(targetId);
        await this.saveState().catch(() => {});
      }
    }
  }

  async waitForCheck(check, targetId) {
    const matches = url => {
      const u = parse(url);
      return !!u && u.hostname === check.ok.host
        && (!check.ok.path || new RegExp(check.ok.path).test(u.pathname))
        && (!check.ok.not_path || !new RegExp(check.ok.not_path).test(u.pathname))
        && (!check.ok.not_search || !new RegExp(check.ok.not_search).test(u.search));
    };
    const end = Date.now() + 150000;
    let lastUrl = '';
    let stable = 0;
    while (Date.now() < end) {
      await sleep(1500);
      const url = this.urlOf(targetId);
      const target = this.targets.get(targetId);
      if (!target) break;
      if (target.needsTab) return 'needs-tab';
      if (target.failed) { lastUrl = url; break; }
      stable = url === lastUrl && matches(url) && !target.busy ? stable + 1 : 0;
      lastUrl = url;
      if (stable >= 3) {
        this.finishLogins(target, true, 'session valid');
        this.status[check.site] = { state: 'ok', at: new Date().toISOString(), note: 'session valid' };
        return 'ok';
      }
    }
    const u = parse(lastUrl);
    if (this.stopped[check.site]) return 'failed';
    this.record(check.site, { outcome: 'failed', note: `check ended on ${u ? u.host + u.pathname : 'no page'}` });
    return 'failed';
  }

  // ---- loopback HTTP control ----

  serve() {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const reply = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body, null, 2)); };
      try {
        if (req.method === 'GET' && url.pathname === '/status') return reply(200, this.snapshot());
        if (req.method !== 'POST') return reply(404, { error: 'not found' });
        if (url.pathname === '/check') return reply(200, await this.check(url.searchParams.get('site')));
        if (url.pathname === '/reset') { this.stopped = {}; this.pausedUntil = 0; await this.saveState(); return reply(200, { reset: true }); }
        if (url.pathname === '/pause') { this.pausedUntil = Date.now() + Number(url.searchParams.get('minutes') ?? 60) * 60000; await this.saveState(); return reply(200, { pausedUntil: new Date(this.pausedUntil).toISOString() }); }
        if (url.pathname === '/resume') { this.pausedUntil = 0; await this.saveState(); return reply(200, { resumed: true }); }
        return reply(404, { error: 'not found' });
      } catch (error) {
        return reply(500, { error: error.message });
      }
    });
    const { host, port } = this.config.listen;
    server.listen(port, host, () => this.log('http', `listening on http://${host}:${port}`));
    return server;
  }

  async start() {
    await this.loadState();
    this.serve();
    this.run();
    const tick = async (fn, label) => {
      try { await fn(); } catch (error) { this.log(label, error.message); }
    };
    await sleep(10000);
    if (this.config.onepassword.probe_minutes > 0) {
      tick(() => this.cdp && this.onePassword.probe(this.cdp, this.defaultContextId), '1password');
      setInterval(() => tick(() => this.cdp && this.onePassword.probe(this.cdp, this.defaultContextId), '1password'),
        this.config.onepassword.probe_minutes * 60000);
    }
    if (this.config.check_interval_minutes > 0 && this.config.checks.length > 0) {
      tick(() => this.check(), 'check');
      setInterval(() => tick(() => this.check(), 'check'), this.config.check_interval_minutes * 60000);
    }
  }
}

async function client(config, method, pathname) {
  const { host, port } = config.listen;
  const response = await fetch(`http://${host}:${port}${pathname}`, { method, signal: AbortSignal.timeout(600000) });
  console.log(await response.text());
  if (!response.ok) process.exitCode = 1;
}

async function main() {
  const [command = 'status', arg] = process.argv.slice(2);
  const config = await loadConfig();
  switch (command) {
    case 'serve': return new Keeper(config).start();
    case 'status': return client(config, 'GET', '/status');
    case 'check': return client(config, 'POST', `/check${arg ? `?site=${encodeURIComponent(arg)}` : ''}`);
    case 'reset': return client(config, 'POST', '/reset');
    case 'pause': return client(config, 'POST', `/pause?minutes=${Number(arg ?? 60)}`);
    case 'resume': return client(config, 'POST', '/resume');
    default:
      console.error('usage: keeper.mjs serve|status|check [site]|reset|pause [minutes]|resume');
      process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
