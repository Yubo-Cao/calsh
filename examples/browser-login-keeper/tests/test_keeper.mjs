// Unit + optional headless Chrome/Chromium E2E tests for examples/browser-login-keeper.
//
//   node --test examples/browser-login-keeper/tests/test_keeper.mjs
//   CHROME_BIN=/path/to/chromium node --test examples/browser-login-keeper/tests/test_keeper.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CDP } from '../cdp.mjs';
import { DEFAULTS, Keeper } from '../keeper.mjs';
import { pickPasskeyButton } from '../onepassword.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    try {
      const found = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (found) return found;
    } catch { /* try next */ }
  }
  return null;
}

test('pickPasskeyButton selects the passkey button and excludes password/other/dismiss controls', () => {
  const en = [
    { index: 0, label: 'Sign in with password', display: 'Sign in with password', disabled: false },
    { index: 1, label: 'Other logins', display: 'Other logins', disabled: false },
    { index: 2, label: 'Dismiss banner', display: 'Dismiss banner', disabled: false },
    { index: 3, label: 'Sign in with Other App — user Other App user Use passkey', display: 'Other App', disabled: false },
    { index: 4, label: 'Sign in with University SSO — alice University SSO alice Use passkey', display: 'University SSO', disabled: false },
  ];
  assert.equal(pickPasskeyButton(en, 'University SSO')?.index, 4);

  const zh = [
    { index: 0, label: '通过密码登录', display: '通过密码登录', disabled: false },
    { index: 1, label: '其他登录信息 其他登录信息', display: '其他登录信息', disabled: false },
    { index: 2, label: '忽略横幅', display: '忽略横幅', disabled: false },
    { index: 3, label: '通过 University SSO — alice 登录 University SSO alice 使用通行密钥', display: 'University SSO alice 使用通行密钥', disabled: false },
  ];
  assert.equal(pickPasskeyButton(zh, 'University SSO')?.index, 3);

  const negativeOnly = [
    { index: 0, label: 'Sign in with password', display: 'Sign in with password', disabled: false },
    { index: 1, label: 'Other logins', display: 'Other logins', disabled: false },
    { index: 2, label: 'Dismiss banner', display: 'Dismiss banner', disabled: false },
    { index: 3, label: 'Cancel', display: 'Cancel', disabled: false },
    { index: 4, label: 'University SSO Use passkey', display: 'disabled', disabled: true },
  ];
  assert.equal(pickPasskeyButton(negativeOnly, 'University SSO'), null);
});

test('rejected-login stops and manual pauses survive a restart until reset/resume', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'browser-login-keeper-state-'));
  const config = { ...DEFAULTS, state_file: path.join(dir, 'state.json'), listen: { host: '127.0.0.1', port: 0 } };
  const restart = async () => { const k = new Keeper(config); await k.loadState(); return k; };
  const post = async (k, pathname) => {
    const srv = k.serve();
    await once(srv, 'listening');
    const res = await fetch(`http://127.0.0.1:${srv.address().port}${pathname}`, { method: 'POST' });
    assert.equal(res.status, 200);
    await res.text();
    srv.close();
  };

  (await restart()).record('duo', { outcome: 'failed', note: 'rejected passcodes', stop: true });
  let k = await restart();
  assert.equal(k.stopped.duo.reason, 'rejected passcodes');
  await post(k, '/reset');
  assert.deepEqual((await restart()).stopped, {});

  await post(await restart(), '/pause?minutes=600');
  assert((await restart()).pausedUntil > Date.now() + 599 * 60000);
  await post(await restart(), '/resume');
  assert.equal((await restart()).pausedUntil, 0);

  await writeFile(config.state_file, '{');
  k = await restart();
  assert.deepEqual([k.stopped, k.pausedUntil], [{}, 0]);
  await k.saveState();
  JSON.parse(await readFile(config.state_file, 'utf8'));
});

const chromeBin = findChrome();

test('Duo passkey E2E: hidden-to-tab escalation, dom-click fallback, trusted mouse click, and passcode fallback', { skip: !chromeBin }, async () => {
  const work = await mkdtemp(path.join(os.tmpdir(), 'browser-login-keeper-e2e-'));
  const USER = 'alice';
  const PASS = 'correct horse "battery" \\ staple';
  const CODE = '654321';
  const log = [];

  const cookies = req => Object.fromEntries((req.headers.cookie ?? '').split(/;\s*/).filter(Boolean).map(c => c.split('=')));
  const body = req => new Promise(resolve => { let data = ''; req.on('data', c => { data += c; }); req.on('end', () => resolve(new URLSearchParams(data))); });
  const htmlPage = (res, html, headers = {}) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }); res.end(`<!doctype html><html><body>${html}</body></html>`); };
  const redirect = (res, location, headers = {}) => { res.writeHead(302, { location, ...headers }); res.end(); };

  let port;
  const origin = host => `http://${host}:${port}`;

  const duoPage = ret => `<title>Duo Login</title><div id="app"></div><script>
    const ret = ${JSON.stringify(ret)};
    const app = document.getElementById('app');
    const show = html => { app.innerHTML = html; };
    function trustPrompt() {
      show('<h2>Is this your device?</h2><button id="trust-browser-button">Yes, this is my device</button>');
      document.getElementById('trust-browser-button').onclick = () => { location.href = ${JSON.stringify(origin('idp.test'))} + '/idp/duo-callback?return=' + encodeURIComponent(ret); };
    }
    window.__completePasskey = () => { fetch('/prompt/passkey', { method: 'POST' }).then(() => trustPrompt()); };
    function webauthnError() {
      show('<h1>Unable to use device</h1><p>Your request timed out.</p><button type="button" id="other">Show other options</button><button type="button" id="retry">Try again</button>');
      document.getElementById('other').onclick = methods;
      document.getElementById('retry').onclick = webauthn;
    }
    function webauthn() {
      if (new URLSearchParams(location.search).get('error') === '1') return webauthnError();
      show('<h2>Verify with this device</h2><button type="button" id="other">Other options</button>');
      document.getElementById('other').onclick = methods;
    }
    function methods() {
      show('<ul>' + ['Verify with this device', 'Duo Push to iOS', 'Duo Mobile passcode Enter a passcode']
        .map((t, i) => '<li><button class="auth-method" data-i="' + i + '">' + t + '</button></li>').join('') + '</ul>');
      document.querySelectorAll('button.auth-method').forEach(b => b.onclick = () => b.dataset.i === '2' ? passcode() : webauthn());
    }
    function passcode(err) {
      show((err ? '<div role="alert">Invalid passcode</div>' : '') + '<form id="f"><input id="passcode-input"><input type="checkbox" id="trust-browser"><button type="submit">Verify</button><button type="button" id="other">Other options</button></form>');
      document.getElementById('other').onclick = methods;
      document.getElementById('f').onsubmit = async e => {
        e.preventDefault();
        const r = await fetch('/prompt/verify', { method: 'POST', body: new URLSearchParams({ code: document.getElementById('passcode-input').value, trust: document.getElementById('trust-browser').checked }) });
        if (!r.ok) return passcode(true);
        trustPrompt();
      };
    }
    webauthn();
  </script>`;

  const server = http.createServer(async (req, res) => {
    const host = (req.headers.host ?? '').split(':')[0];
    const url = new URL(req.url, origin(host));
    log.push(`${req.method} ${host}${url.pathname}`);
    const c = cookies(req);
    if (host === 'app.test') {
      if (url.pathname === '/sso-complete') return redirect(res, url.searchParams.get('return'), { 'set-cookie': 'app=1; Path=/' });
      if (c.app) return htmlPage(res, '<h1>App Dashboard</h1>');
      return redirect(res, `${origin('idp.test')}/idp/sso?return=${encodeURIComponent(origin('app.test') + url.pathname)}`);
    }
    if (host === 'idp.test') {
      const ret = url.searchParams.get('return') ?? origin('app.test');
      const back = `${origin('app.test')}/sso-complete?return=${encodeURIComponent(ret)}`;
      if (url.pathname === '/idp/duo-callback') return redirect(res, back, { 'set-cookie': 'idp=1; Path=/' });
      if (req.method === 'GET') {
        if (c.idp) return redirect(res, back);
        return htmlPage(res, `<form method="post"><input name="j_username"><input type="password" name="j_password"><button type="submit" name="_eventId_proceed">Login</button></form>`);
      }
      const form = await body(req);
      assert.equal(form.get('j_username'), USER);
      assert.equal(form.get('j_password'), PASS);
      return redirect(res, `${origin('api-test.duosecurity.test')}/prompt/ABC?return=${encodeURIComponent(ret)}`);
    }
    if (host === 'api-test.duosecurity.test') {
      if (url.pathname === '/prompt/passkey') { log.push('duo-passkey'); res.writeHead(200); return res.end(); }
      if (url.pathname === '/prompt/verify') {
        const form = await body(req);
        log.push(`duo-verify:${form.get('code') === CODE}:${form.get('trust')}`);
        res.writeHead(form.get('code') === CODE ? 200 : 403);
        return res.end();
      }
      return htmlPage(res, duoPage(url.searchParams.get('return') ?? origin('app.test')));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  const duoStub = path.join(work, 'duo-stub');
  await writeFile(duoStub, `#!/bin/sh\necho ${CODE}\n`);
  await chmod(duoStub, 0o755);

  // Pick a free loopback port for headless Chromium's CDP.
  const probeSrv = http.createServer();
  await new Promise(resolve => probeSrv.listen(0, '127.0.0.1', resolve));
  const cdpPort = probeSrv.address().port;
  await new Promise(resolve => probeSrv.close(resolve));

  const browser = spawn(chromeBin, [
    `--user-data-dir=${path.join(work, 'profile')}`,
    `--remote-debugging-port=${cdpPort}`,
    '--headless=new',
    '--disable-background-networking',
    '--disable-component-update',
    '--password-store=basic',
    '--no-first-run',
    `--host-resolver-rules=MAP *.test 127.0.0.1:${port}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let keeper;
  let cdp;
  try {
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${cdpPort}/json/version`); break; } catch { await sleep(250); }
    }
    const config = {
      ...DEFAULTS,
      cdp: `http://127.0.0.1:${cdpPort}`,
      listen: { host: '127.0.0.1', port: 0 },
      state_file: path.join(work, 'state.json'),
      hosts: { idp: 'idp.test', duo: '^api-test\\.duosecurity\\.test$' },
      login: {
        username_command: ['printf', '%s', USER],
        password_command: ['printf', '%s', PASS],
      },
      duo: { ...DEFAULTS.duo, command: [duoStub], prefer_passkey: true, passkey_item: 'University SSO' },
      checks: [
        { site: 'app', url: `${origin('app.test')}/`, ok: { host: 'app.test', not_path: '^/login' }, extension_fallback: true },
      ],
    };

    keeper = new Keeper(config);
    keeper.run();
    for (let i = 0; i < 40 && !keeper.cdp; i++) await sleep(250);
    cdp = await CDP.connect(config.cdp);

    const open = async url => (await cdp.send('Target.createTarget', { url })).targetId;
    const waitUrl = async (targetId, predicate, ms = 60000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const u = keeper.urlOf(targetId);
        if (predicate(u)) return u;
        await sleep(300);
      }
      throw new Error(`timeout on ${keeper.urlOf(targetId)}; events=${keeper.events.slice(-8).join(' | ')}`);
    };

    keeper.onePassword.state = 'unlocked';
    keeper.onePassword.checkedAt = Date.now();

    const created = [];
    const origSend = keeper.cdp.send.bind(keeper.cdp);
    keeper.cdp.send = async (method, params, ...rest) => {
      if (method === 'Target.createTarget') created.push(params);
      return origSend(method, params, ...rest);
    };

    // Second real renderer playing the role of 1Password's universal-sign-on OOPIF.
    const usoId = await open('about:blank');
    const usoFrame = await cdp.attach(usoId);
    const setupUso = () => usoFrame.evaluate(`(() => {
      window.__clicks = [];
      document.body.style.margin = '0';
      document.body.innerHTML = '<div id="root"><div style="transform:translateY(-98px)">'
        + '<button aria-label="Sign in with password"></button>'
        + '<div id="pk" role="button" tabindex="0" aria-label="Sign in with University SSO — alice">University SSO\\nalice\\nUse passkey</div>'
        + '<button aria-label="Other logins">Other logins</button>'
        + '<button aria-label="Dismiss banner"></button>'
        + '</div></div>';
      document.getElementById('pk').onclick = e => { window.__clicks.push({ isTrusted: e.isTrusted }); };
    })()`);

    const realConfirm = keeper.onePassword.confirmPasskey.bind(keeper.onePassword);
    let dropMouse = true;
    keeper.onePassword.confirmPasskey = async (_, session, opts) => {
      await setupUso();
      const fakeUrl = `chrome-extension://${config.onepassword.extension_id}/inline/universal-sign-on/universal-sign-on.html`;
      const fake = {
        on(listener) {
          listener('Target.attachedToTarget', { sessionId: usoFrame.sessionId, targetInfo: { type: 'iframe', url: '' } }, session.sessionId);
          return () => {};
        },
        async send(method, params, id) {
          assert.equal(id, usoFrame.sessionId);
          if (dropMouse && method === 'Input.dispatchMouseEvent') return {};
          if (method === 'Runtime.evaluate' && params.expression.includes('location.href')) {
            const r = await usoFrame.send(method, params);
            if (r.result?.value && typeof r.result.value === 'object') {
              r.result.value.href = fakeUrl;
              r.result.value.url = fakeUrl;
            }
            return r;
          }
          if (method === 'Runtime.callFunctionOn' && params.arguments?.[0]?.value === fakeUrl) {
            params.arguments[0].value = 'about:blank';
          }
          return usoFrame.send(method, params);
        },
      };
      const result = await realConfirm(fake, session, opts);
      if (result.clicked) await session.evaluate('window.__completePasskey?.()');
      return result;
    };

    // 1. Hidden check hits Duo → escalates [true, false] → dom-click fallback → 0 passcodes used.
    assert.deepEqual(await keeper.check('app'), { app: 'ok' });
    const appTries = created.filter(t => t.url === `${origin('app.test')}/`);
    assert.deepEqual(appTries.map(t => !!t.hidden), [true, false]);
    assert.equal(keeper.passkeyObservations.at(-1).method, 'dom-click');
    assert.deepEqual(await usoFrame.evaluate('window.__clicks'), [{ isTrusted: false }]);
    assert.equal(log.filter(l => l.startsWith('duo-verify:')).length, 0);

    // 2. Active tab delivers trusted mouse click → exactly 1 click, e.isTrusted === true, 0 passcodes.
    dropMouse = false;
    await cdp.send('Storage.clearCookies');
    keeper.limiter.hits = [];
    const tab = await open(`${origin('app.test')}/course/1`);
    await waitUrl(tab, u => u === `${origin('app.test')}/course/1` && log.filter(l => l === 'duo-passkey').length === 2);
    assert.equal(keeper.passkeyObservations.at(-1).method, 'mouse');
    assert.deepEqual(await usoFrame.evaluate('window.__clicks'), [{ isTrusted: true }]);
    assert.equal(log.filter(l => l.startsWith('duo-verify:')).length, 0);

    // 3. WebAuthn timeout ("Unable to use device" + "Show other options") falls back to duo passcode.
    keeper.config.duo.prefer_passkey = false;
    keeper.onePassword.confirmPasskey = realConfirm;
    await cdp.send('Storage.clearCookies');
    keeper.limiter.hits = [];
    const errTab = await open(`${origin('api-test.duosecurity.test')}/prompt/ABC?error=1&return=${encodeURIComponent(`${origin('app.test')}/course/2`)}`);
    await waitUrl(errTab, u => u === `${origin('app.test')}/course/2`);
    assert.deepEqual(log.filter(l => l.startsWith('duo-verify:')), ['duo-verify:true:true']);

    // 4. No secret leaked into keeper state or logs.
    const dump = JSON.stringify(keeper.snapshot());
    for (const secret of [PASS, CODE]) assert(!dump.includes(secret), 'secret leaked into state/log');
  } finally {
    cdp?.close();
    keeper?.stop();
    browser.kill('SIGKILL');
    server.close();
  }
});
