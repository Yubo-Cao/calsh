# browser-login-keeper (stock Chrome / Chromium)

Answers **Duo Universal Prompt** in any standard Chrome or Chromium browser started with
`--remote-debugging-port=9222` (no custom browser build, no npm dependencies — pure Node.js 22+).

The main goal is to **eliminate Duo Mobile API and HOTP passcode invocations for web logins**:

1. **1Password Passkey first (zero Duo Mobile invocations):** Register a 1Password passkey in your Duo Device Management portal once. Whenever Duo Universal Prompt challenges a tab, this keeper confirms 1Password's WebAuthn passkey banner instead of sending a push or burning an HOTP passcode.
2. **Always clicks *Trust this browser* (`#trust-browser-button`):** Preserves Duo's long-lived browser trust cookie (~30 days), so even passkey prompts only happen when Duo's trust cookie expires.
3. **Hidden checks with on-demand tab escalation:** Optional periodic session checks start in hidden targets (`Target.createTarget({ hidden: true })`, zero tab-strip churn). Only when a check actually hits Duo while 1Password is unlocked does it close the hidden target and retry once in a temporary background tab where the 1Password extension's content scripts can run — then closes the tab.
4. **Clean fallback to `duo passcode`:** If 1Password is locked or unavailable, or if WebAuthn fails (*Device couldn't be used* / *Show other options*), it switches to *Duo Mobile passcode* using `bin/duo passcode` from this repo. It never waits on or approves a Duo Push to your phone.

## Why stock background-tab clicks normally fail on 1Password passkeys

Three Chromium/1Password behaviors break naive CDP scripts on background tabs:

1. **Empty initial OOPIF URL:** When `Target.attachedToTarget` first fires for 1Password's newly injected `universal-sign-on.html` out-of-process iframe, `targetInfo.url` is often `""`. `onepassword.mjs` polls each child iframe's live `location.href` instead.
2. **Frozen slide-in animation off-screen:** On a background tab, `requestAnimationFrame` is throttled, leaving 1Password's banner frozen mid-animation (`transform: translateY(-98px)`, placing the passkey button above `y = 0`). Before clicking, `onepassword.mjs` enables `Emulation.setFocusEmulationEnabled`, finishes pending animations, and clears off-screen ancestor transforms.
3. **Compositor-dropped synthetic mouse events:** On an unfocused background tab, Chromium's compositor can silently drop `Input.dispatchMouseEvent` routed to an extension OOPIF. `onepassword.mjs` arms a one-shot capture listener on `mousedown`/`click`, sends a trusted `Input.dispatchMouseEvent` to the **child OOPIF session** first, and falls back to `el.focus(); el.click()` (with `userGesture: true`) **only** when zero mouse events arrived — avoiding both focus theft (`Target.activateTarget`) and double activation.

## Setup

1. Launch your regular Chrome or Chromium with loopback CDP enabled:

   ```bash
   chromium --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1
   ```

   Keep the 1Password browser extension installed and unlocked, and enroll a passkey for your Duo account in your Duo Device Management portal.

2. Copy and edit the example config (only Duo is active by default; Shibboleth IdP autofill and periodic `checks` are opt-in):

   ```bash
   install -d -m 700 ~/.config/browser-login-keeper
   cp examples/browser-login-keeper/config.example.json ~/.config/browser-login-keeper/config.json
   ```

3. Run the daemon and inspect status:

   ```bash
   node examples/browser-login-keeper/keeper.mjs serve
   node examples/browser-login-keeper/keeper.mjs status
   node examples/browser-login-keeper/keeper.mjs check       # run configured checks now
   node examples/browser-login-keeper/keeper.mjs pause 30    # pause for manual logins
   node examples/browser-login-keeper/keeper.mjs resume
   node examples/browser-login-keeper/keeper.mjs reset       # clear 6 h stops after fixing a bad password
   ```

`status` reports `passkeyObservations` (extension frame URLs, observed button labels, and whether each click was delivered via `mouse` or `dom-click`).

## Safety limits

- Loopback-only HTTP control (`127.0.0.1:3461`) and loopback CDP.
- Rate-limited: at most 8 login steps per 15 minutes; at most 3 attempts per site per tab in 2 minutes.
- Credential errors (or 2 rejected Duo passcodes) stop that site for 6 hours, persisted across restarts until `reset`.
- Credentials (if Shibboleth IdP autofill is configured) reach the page only as `Runtime.callFunctionOn` arguments and never appear in logs, state files, or command lines.
- Never touches a phone push.

## Tests

Zero external dependencies (Node.js 22+):

```bash
node --test examples/browser-login-keeper/tests/test_keeper.mjs
```

If `chromium`, `google-chrome`, or `CHROME_BIN` is available, the suite automatically runs end-to-end browser tests in an isolated temporary profile covering:

- Passkey button selection (English & Chinese, excluding password-fallback / other logins / dismiss).
- Persisted rejected-login stops and manual pauses across restarts.
- Hidden-to-background-tab escalation on Duo, frozen `translateY(-98px)` unfreeze, and `dom-click` fallback when background mouse events are dropped (0 `duo passcode` calls).
- Trusted `mouse` click delivery (`e.isTrusted === true`, 0 double-clicks, 0 `duo passcode` calls).
- Fallback from Duo WebAuthn timeout (*Device couldn't be used* / *Show other options*) to `duo passcode`.
- Zero secrets in keeper logs or state.
