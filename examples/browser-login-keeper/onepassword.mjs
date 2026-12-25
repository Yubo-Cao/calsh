// 1Password browser extension integration over standard Chrome DevTools Protocol.
//
// Works on stock Chrome / Chromium (--remote-debugging-port) with zero custom browser
// patches: probes lock state from the extension's popup page and confirms WebAuthn
// passkey prompts rendered inside 1Password's universal-sign-on OOPIF.
import { Session } from './cdp.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const POPUP_PROBE = `(() => {
  const visible = el => el && el.getClientRects().length > 0;
  if (visible(document.querySelector('input[type=password]'))) return 'extension';
  const buttons = [...document.querySelectorAll('button')].filter(visible).map(b => b.innerText.trim());
  if (buttons.some(t => /^(打开 1Password|Open 1Password|Unlock 1Password|解锁 1Password)$/i.test(t))) return 'app';
  if (visible(document.querySelector('input[type=search]')) || visible(document.querySelector('input[placeholder]'))) return 'unlocked';
  return 'unknown';
})()`;

const PASSKEY_EXPLICIT = /通行密钥|passkey/i;
const PASSKEY_POSITIVE = /通行密钥|passkey|登录|sign in|log in|continue|继续|确认|confirm|使用|use/i;
const PASSKEY_NEGATIVE = /cancel|取消|other|其他|不要|不用|不了|不保存|不使用|no thanks|close|关闭|save|保存|忽略|dismiss|密码|password/i;

// Choose the passkey confirmation button from an inline extension frame's visible buttons.
// Excludes password-fallback, dismiss, and "other logins" controls; prefers explicit passkey
// controls and, when multiple match, the configured login item title.
export function pickPasskeyButton(buttons, item = '') {
  const wanted = (item || '').trim().toLowerCase();
  const candidates = buttons.filter(b => !b.disabled && b.label && !PASSKEY_NEGATIVE.test(b.label));
  const choose = pool => (wanted && pool.find(b => b.label.toLowerCase().includes(wanted))) || pool[0] || null;
  return choose(candidates.filter(b => PASSKEY_EXPLICIT.test(b.label)))
    || choose(candidates.filter(b => PASSKEY_POSITIVE.test(b.label)));
}

// On unfocused background tabs, 1Password's universal-sign-on slide-in animation can stay
// frozen above y=0 (e.g. translateY(-98px)), and Chromium's compositor can drop synthetic
// Input.dispatchMouseEvent sent to the OOPIF. Unfreeze any off-screen transform, arm a
// one-shot capture listener, dispatch trusted mouse events first, and fall back to
// el.click() (with userGesture: true) ONLY if zero mousedown/click events arrived.
const UNFREEZE_AND_ARM = `
  const unfreezeAndArm = el => {
    let r = el.getBoundingClientRect();
    if (r.top < 0 || r.bottom <= 0 || r.left < 0) {
      for (const anim of document.getAnimations?.() ?? []) { try { anim.finish(); } catch {} }
      r = el.getBoundingClientRect();
      if (r.top < 0 || r.bottom <= 0 || r.left < 0) {
        for (let p = el; p && p !== document.documentElement; p = p.parentElement) {
          if (getComputedStyle(p).transform !== 'none') p.style.transform = 'none';
        }
      }
    }
    el.scrollIntoView({ block: 'nearest' });
    r = el.getBoundingClientRect();
    const state = { el, fired: false };
    globalThis.__lkClick = state;
    const mark = () => { if (globalThis.__lkClick === state) state.fired = true; };
    el.addEventListener('mousedown', mark, { capture: true, once: true });
    el.addEventListener('click', mark, { capture: true, once: true });
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };`;

const FINISH_ARMED_CLICK = `(() => {
  const state = globalThis.__lkClick;
  delete globalThis.__lkClick;
  if (!state || state.fired || !state.el?.isConnected) return 'mouse';
  state.el.focus?.();
  state.el.click();
  return 'dom-click';
})()`;

async function clickArmedButton(child, { x, y }) {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await child.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  }
  await sleep(150);
  return child.evaluate(FINISH_ARMED_CLICK).catch(() => 'mouse');
}

export class OnePassword {
  constructor(config) {
    this.config = config.onepassword;
    this.state = 'unknown';
    this.checkedAt = 0;
  }

  summary() {
    return { state: this.state, checkedAt: this.checkedAt || null };
  }

  async probe(cdp, browserContextId) {
    const url = `chrome-extension://${this.config.extension_id}/popup/index.html`;
    let targetId;
    for (const hidden of [true, false]) {
      const options = { url, background: true };
      if (browserContextId) options.browserContextId = browserContextId;
      if (hidden) options.hidden = true;
      try {
        ({ targetId } = await cdp.send('Target.createTarget', options));
        break;
      } catch (error) {
        if (hidden) continue;
        throw error;
      }
    }
    const session = await cdp.attach(targetId);
    try {
      let state = 'unknown';
      for (let i = 0; i < 16 && state === 'unknown'; i++) {
        await sleep(500);
        state = await session.evaluate(POPUP_PROBE).catch(() => 'unknown');
      }
      this.state = state === 'unknown' ? this.state : state;
      this.checkedAt = Date.now();
      return state;
    } finally {
      await session.detach();
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }
  }

  // Answer a WebAuthn passkey prompt shown inside 1Password's inline universal-sign-on OOPIF.
  // Returns { clicked, method, frames, seen } for diagnostics.
  async confirmPasskey(cdp, session, { item = '', timeoutMs = 20000 } = {}) {
    const prefix = `chrome-extension://${this.config.extension_id}/`;
    const children = new Set();
    const off = cdp.on((method, params, parent) => {
      if (parent !== session.sessionId) return;
      if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe') children.add(params.sessionId);
      if (method === 'Target.detachedFromTarget') children.delete(params.sessionId);
    });
    const seen = new Set();
    const frames = new Set();
    try {
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      await session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const scanned = [];
        for (const id of [...children]) {
          const child = new Session(cdp, id);
          // Inspect live location.href: Target.attachedToTarget often reports url: "" initially.
          const probe = await child.evaluate(`(() => {
            const visible = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
            const clean = s => (s || '').trim().replace(/\\s+/g, ' ');
            const buttons = [...document.querySelectorAll('button, [role=button]')].filter(visible).map((b, index) => {
              const aria = clean(b.getAttribute('aria-label'));
              const text = clean(b.innerText || b.textContent);
              const label = [aria, text].filter(Boolean).join(' ').slice(0, 120);
              return { index, aria, text, label, display: (text || aria).slice(0, 60), disabled: !!b.disabled };
            });
            return { href: location.href, url: location.href.split(/[?#]/)[0], buttons };
          })()`).catch(() => null);
          if (!probe || !probe.url.startsWith(prefix)) continue;
          scanned.push({ child, probe });
        }
        scanned.sort((a, b) => Number(b.probe.url.includes('/inline/universal-sign-on/')) - Number(a.probe.url.includes('/inline/universal-sign-on/')));
        for (const { child, probe } of scanned) {
          frames.add(probe.url);
          probe.buttons.forEach(b => { if (b.display) seen.add(b.display); });
          const pick = pickPasskeyButton(probe.buttons, item);
          if (!pick) continue;
          const point = await child.call(`function(href, index, aria, text) {
            ${UNFREEZE_AND_ARM}
            if (location.href !== href) return null;
            const visible = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
            const clean = s => (s || '').trim().replace(/\\s+/g, ' ');
            const buttons = [...document.querySelectorAll('button, [role=button]')].filter(visible);
            const matches = b => clean(b.getAttribute('aria-label')) === aria && clean(b.innerText || b.textContent) === text;
            const el = (buttons[index] && matches(buttons[index])) ? buttons[index] : buttons.find(matches);
            if (!el || el.disabled) return null;
            return unfreezeAndArm(el);
          }`, probe.href, pick.index, pick.aria, pick.text).catch(() => null);
          if (!point) continue;
          const method = await clickArmedButton(child, point);
          return { clicked: pick.display, method, frames: [...frames], seen: [...seen] };
        }
        await sleep(300);
      }
      return { clicked: null, method: null, frames: [...frames], seen: [...seen] };
    } finally {
      off();
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
      await session.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
    }
  }
}
