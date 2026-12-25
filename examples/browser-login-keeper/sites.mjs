// Login handlers for Duo Universal Prompt and (optionally) a Shibboleth IdP.
// Credentials reach the page only as CDP function arguments and never appear in logs.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const HELPERS = `
  const visible = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const text = el => (el.innerText || (el.matches?.('input[type=button], input[type=submit]') && el.value) || el.textContent || '').trim().replace(/\\s+/g, ' ');
  const setValue = (el, value) => {
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };`;

const ERROR_SELECTORS = '.form-error, .output--failure, .form-element--error, .errors, .error, .alert-danger, .alert-error, .flash-alert, .login-error, #login_error, [role=alert]';

async function pageError(session) {
  return session.evaluate(`(() => { ${HELPERS}
    const msg = [...document.querySelectorAll(${JSON.stringify(ERROR_SELECTORS)})].filter(visible).map(text).join(' ').trim();
    if (/csrf|expired|session timed out|过期/i.test(msg)) return 'expired';
    if (/incorrect|invalid|password|username|credential|failed|wrong|错误|不正确/i.test(msg)) return 'incorrect credentials';
    return msg ? 'login alert' : null;
  })()`);
}

// ---- Optional Shibboleth IdP ----------------------------------------------------------

async function shibbolethIdp(ctx) {
  const { session, keeper, target } = ctx;
  if (!keeper.hasLoginCredentials()) return { outcome: 'skip' };
  const state = await session.evaluate(`(() => { ${HELPERS}
    return {
      form: visible(document.querySelector('input[name=j_username]')) && visible(document.querySelector('input[name=j_password]')),
      stale: /Stale Request/i.test(document.title),
    };
  })()`);
  if (state.stale) {
    if (!target.returnUrl) return { outcome: 'failed', note: 'stale IdP request and no page to return to' };
    await session.send('Page.navigate', { url: target.returnUrl });
    return { outcome: 'navigated', note: 'stale IdP request; reopened original page' };
  }
  const error = await pageError(session);
  if (error) return { outcome: 'failed', stop: true, note: `IdP rejected login: ${error}` };
  if (!state.form) return { outcome: 'skip' };
  keeper.limiter.take('idp');
  const [username, password] = await Promise.all([keeper.readUsername(), keeper.readPassword()]);
  const ok = await session.call(`function (href, username, password) { ${HELPERS}
    if (location.href !== href) return false;
    const u = document.querySelector('input[name=j_username]');
    const p = document.querySelector('input[name=j_password]');
    const b = document.querySelector('button[name=_eventId_proceed], button[type=submit], input[type=submit]');
    if (!visible(u) || !visible(p) || !visible(b)) return false;
    setValue(u, username);
    setValue(p, password);
    b.click();
    return true;
  }`, ctx.url.href, username, password);
  return ok ? { outcome: 'submitted' } : { outcome: 'failed', note: 'IdP form changed before submit' };
}

// ---- Duo Universal Prompt -------------------------------------------------------------

const OTHER_OPTIONS = /^(显示)?其他选项$|^(Show )?Other options$/i;
const RETRY_BUTTON = /^(重试|Try again)$/i;

const DUO_SNAPSHOT = `(() => { ${HELPERS}
  const buttons = [...document.querySelectorAll('button, a')].filter(visible);
  const body = text(document.body);
  return {
    passcode: visible(document.querySelector('#passcode-input')),
    trustButton: visible(document.querySelector('#trust-browser-button')),
    otherOptions: buttons.some(b => ${OTHER_OPTIONS}.test(text(b))),
    retryButton: buttons.some(b => ${RETRY_BUTTON}.test(text(b))),
    methods: [...document.querySelectorAll('button.auth-method')].filter(visible).map(text),
    webauthn: /使用设备验证|Verify with (this )?device|Touch ID|security key|安全密钥|Windows Hello|passkey|通行密钥/i.test(body),
    webauthnError: /无法使用设备|Unable to use|Couldn'?t verify|timed out|已被取消|已超时/i.test(body),
    push: /Duo Push/i.test(body) && !document.querySelector('button.auth-method'),
    error: [...document.querySelectorAll('[role=alert], .message--error, .Message--error, .error')].some(el => visible(el) && text(el)),
  };
})()`;

const DEVICE_METHOD = /设备验证|Verify with (this )?device|Touch ID|Security key|安全密钥|Windows Hello|passkey|通行密钥/i;
const PASSCODE_METHOD = /Duo Mobile (密码|passcode)|Enter a passcode|输入.*验证码/i;

const clickText = (session, pattern, selector = 'button, a') => session.call(`function (selector, source) { ${HELPERS}
  const re = new RegExp(source, 'i');
  const el = [...document.querySelectorAll(selector)].filter(visible).find(e => re.test(text(e)));
  if (!el) return false;
  el.click();
  return true;
}`, selector, pattern.source);

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function duo(ctx) {
  const { session, keeper, target } = ctx;
  const config = keeper.config.duo;
  const canTryPasskey = config.prefer_passkey && await keeper.onePasswordUnlocked(target.ctx);
  // Proactive checks start in hidden targets (no tab-strip churn, no extension content scripts).
  // Escalate once to a background tab only when Duo challenges and 1Password is unlocked, so
  // passkey answers Duo with zero HOTP passcode / Duo Mobile API hits.
  if (canTryPasskey && (target.hidden || target.type !== 'page') && target.canEscalate) {
    return { outcome: 'needs-tab', note: 'Duo passkey needs a browser tab for the 1Password extension' };
  }
  const preferPasskey = canTryPasskey && !target.hidden && target.type === 'page';
  const deadline = Date.now() + config.timeout_seconds * 1000;
  const steps = [];
  let triedPasskey = !preferPasskey;
  let retriedWebauthn = false;
  let passcodes = 0;

  while (Date.now() < deadline) {
    if (!keeper.isDuoUrl(keeper.urlOf(target.id))) return { outcome: 'done', note: steps.join(' > ') };
    const s = await session.evaluate(DUO_SNAPSHOT).catch(() => null);
    if (!s) { await sleep(1000); continue; }
    if (s.error && steps.at(-1) === 'passcode' && passcodes >= config.max_passcodes) {
      return { outcome: 'failed', stop: true, note: `Duo rejected ${passcodes} passcodes` };
    }
    if (s.trustButton) {
      await session.evaluate(`document.querySelector('#trust-browser-button').click()`);
      steps.push('trust-browser');
      const trustEnd = Math.min(deadline, Date.now() + 4000);
      while (Date.now() < trustEnd && keeper.isDuoUrl(keeper.urlOf(target.id))) await sleep(500);
      continue;
    }
    if (s.passcode && !triedPasskey && s.otherOptions) {
      await clickText(session, OTHER_OPTIONS);
      steps.push('other-options');
      await sleep(1500);
      continue;
    }
    if (s.passcode) {
      if (passcodes >= config.max_passcodes) return { outcome: 'failed', stop: true, note: 'Duo passcode limit reached' };
      keeper.limiter.take('duo');
      const code = await keeper.duoPasscode();
      passcodes += 1;
      await session.call(`function (code) { ${HELPERS}
        const input = document.querySelector('#passcode-input');
        setValue(input, code);
        const trust = document.querySelector('#trust-browser');
        if (trust && !trust.checked) trust.click();
        const verify = [...document.querySelectorAll('button')].filter(visible)
          .find(b => b.type === 'submit' || /^(验证|Verify|Log In|登录)$/i.test(text(b)));
        if (verify) verify.click();
      }`, code);
      steps.push('passcode');
      await sleep(4000);
      continue;
    }
    if (s.methods.length) {
      const device = s.methods.find(m => DEVICE_METHOD.test(m));
      if (!triedPasskey && device) {
        await clickText(session, new RegExp(escapeRegex(device)), 'button.auth-method');
        steps.push('device-method');
      } else if (s.methods.some(m => PASSCODE_METHOD.test(m))) {
        await clickText(session, PASSCODE_METHOD, 'button.auth-method');
        steps.push('passcode-method');
      } else {
        return { outcome: 'failed', stop: true, note: `no usable Duo method among: ${s.methods.join(' | ')}` };
      }
      await sleep(1500);
      continue;
    }
    if (s.retryButton && !triedPasskey && !retriedWebauthn && !s.webauthn) {
      retriedWebauthn = true;
      await clickText(session, RETRY_BUTTON);
      steps.push('retry-device');
      await sleep(1500);
      continue;
    }
    if (s.webauthn && !triedPasskey) {
      triedPasskey = true;
      const result = await keeper.onePassword.confirmPasskey(keeper.cdp, session, {
        item: keeper.config.duo.passkey_item ?? '',
        timeoutMs: config.passkey_timeout_seconds * 1000,
      });
      keeper.recordPasskeyObservation(result);
      steps.push(result.clicked ? `passkey:${result.clicked}` : 'passkey:none');
      if (result.clicked) {
        const settleEnd = Math.min(deadline, Date.now() + 12000);
        while (Date.now() < settleEnd) {
          if (!keeper.isDuoUrl(keeper.urlOf(target.id))) return { outcome: 'done', note: steps.join(' > ') };
          const next = await session.evaluate(DUO_SNAPSHOT).catch(() => null);
          if (next && (next.trustButton || next.webauthnError || next.passcode || next.methods.length)) break;
          await sleep(500);
        }
        continue;
      }
    }
    if (s.otherOptions && (s.webauthn || s.webauthnError || s.push)) {
      // Never wait on a phone push; switch to passcode fallback.
      await clickText(session, OTHER_OPTIONS);
      steps.push('other-options');
      await sleep(1500);
      continue;
    }
    await sleep(1000);
  }
  return { outcome: 'failed', note: `Duo prompt timed out after ${steps.join(' > ') || 'no step'}` };
}

export function buildSites(config) {
  const h = config.hosts;
  const duoHost = new RegExp(h.duo);
  const sites = [
    { name: 'duo', matches: u => duoHost.test(u.hostname) && /^\/(frame|prompt)\//.test(u.pathname), run: duo },
  ];
  if (h.idp) {
    sites.unshift({
      name: 'idp',
      matches: u => u.hostname === h.idp && u.pathname.startsWith('/idp/'),
      run: shibbolethIdp,
    });
  }
  return sites;
}
