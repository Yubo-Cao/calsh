# Architecture

## The pieces

```
calsh          bash     Caltech SSH wrapper. Runs ssh with SSH_ASKPASS=duo-askpass.
  └─ duo-askpass   python   Picks the headless device in the Duo menu, then starts:
       └─ duo-approve   bash     Approves one push, or gives up at a timeout.
            └─ duo-headless   python   The Duo v2 push protocol.
                 └─ api-XXXXXXXX.duosecurity.com   (RSA-2048 + SHA512 signed requests)

duo            bash     Desktop wrapper: listen, approve, deny, passcode, status, enroll.
  └─ duo-headless
```

## On-demand, not always-on

The single biggest design decision: this project does not run a daemon. The reasons are documented in [`examples/systemd/README.md`](../examples/systemd/README.md); the short version is "24/7 polling at 5-second intervals gets Duo accounts flagged in roughly three weeks."

Instead, every entry point in the diagram above is **explicitly invoked** by something — a user typing `calsh`, an SSH wrapper detecting a Duo prompt, or a person running `duo listen` in a terminal because they're about to log in somewhere. The poller is bounded by a timeout (typically 60–300 s) and exits on first handled push. Volume against Duo's transaction endpoint is then proportional to actual login activity, which is what Duo's infrastructure expects from a real device.

## Why bash wrappers around a Python CLI?

- **`duo-headless` is Python** because the v2 push protocol involves RSA-2048 + SHA512 signing, base64-encoded headers, and HTTP — all of which are nightmarish in pure shell.
- **`duo-approve` is bash** so it can be invoked from askpass helpers and other shell glue.
- **`duo-askpass` is Python, standard library only**, because it parses the Duo menu. It runs on the system `python3`, without the venv.
- **`duo` is bash** so the user-facing top-level command stays light and uniform with the rest of the tooling. It dispatches to `duo-headless` subcommands behind the scenes.
- **`calsh` is bash** because all it does is check for a live ControlMaster, serialize cold master creation with `flock` when `ControlPersist` is enabled (preventing duplicate Duo pushes on concurrent starts), and `exec ssh` with the right environment.
- **`examples/browser-login-keeper/` is zero-dependency Node.js (22+)** talking standard Chrome DevTools Protocol to stock Chrome/Chromium (`--remote-debugging-port=9222`), preferring a local 1Password WebAuthn passkey + *Trust this browser* on Duo Universal Prompt so web logins invoke Duo Mobile zero times and fall back to `duo passcode` only when needed.

## TTY-safe interactive auth

A common gotcha when scripting around OpenSSH 2FA is preseeding stdin (`<<< "2\n"`) — this works for noninteractive commands but immediately closes the remote shell's stdin, making interactive `ssh` sessions unusable.

`calsh` uses a different mechanism: `SSH_ASKPASS_REQUIRE=force` with `duo-askpass`. OpenSSH consults the askpass helper for password/passphrase queries even when a TTY is present, but doesn't redirect the user's stdin into ssh. After auth, the user's TTY is attached to the remote shell normally. The trade-off: `calsh` is interactive-friendly but doesn't give you the desktop-alert fallback of `ssh-alert.sh`.

## Choosing the menu entry

OpenSSH passes the whole Duo prompt, menu included, to the askpass helper. `duo-askpass` picks the first *push* entry whose label has no phone number, because every other entry pushes, calls or texts a real phone. It does not go by position: Duo reorders the menu when a device is added or removed.

When no entry qualifies, or the prompt is something else (a host-key confirmation, a key passphrase), it answers nothing and ssh reports a failed login. `SSH_DUO_OPTION=N` forces an entry; if that entry is a phone, the approver is not started.

The approver starts only after an entry is chosen, so a connection that never shows a Duo prompt never contacts Duo. It approves one push and exits. A second push that happens to be pending was not started by this login and is left alone.

## Verified push (number challenge) support

Duo has two verified-push variants:

1. **Number-match** — the push payload includes a code; the device displays it; the user confirms it matches the originating site by tapping Approve. `_extract_code` scans the transaction attributes (`code`, `verification_code`, `step_up_code`, etc.) and renders the result in the notification body. Permissive on purpose: different deployments use different key names, and we'd rather show a code we found than miss one we didn't recognize.

2. **Code-entry** — the originating site shows the code; the device asks the user to *type* it; the user has to physically read it off the browser. The transaction does *not* include the code (that would defeat the security purpose). For this flow `duo listen` sets `--prompt-code`: after the user clicks Approve, a `kdialog`/`zenity` input box pops up to collect the code. Cancel → treated as Deny.

Both flows POST `answer=approve` with the code attached under several plausible parameter names (`txid_code`, `step_up_code`, `pin_data`, `verification_code`). Plain push ignores extras. See [docs/PROTOCOL.md](PROTOCOL.md) for the protocol-level details and known unknowns.

## Device profile / spoofing posture

We pose as a current iOS Duo Mobile install:

| Field | Value |
|---|---|
| `platform` | `iOS` |
| `version` | `18.5` |
| `manufacturer` | `Apple` |
| `model` | `arm64` |
| `app_id` | `com.duosecurity.DuoMobile` |
| `app_version` | `4.107.0` |
| `build_version` | `22F76` |
| `device_name` | `iPad` (customisable via `--device-name`) |
| User-Agent | `DuoMobileApp/4.107.0 (arm64; iOS 18.5); Client: Foundation` |

Constants live at the top of `bin/duo-headless` — `DUO_APP_VERSION`, `IOS_VERSION`, etc. The User-Agent is sent on **every** API call (activation, transactions GET, reply POST), not just enrollment.

This matters for two reasons:

1. **Version floor enforcement.** Duo started rejecting Duo Mobile versions below 4.85.0 on 2026-02-02. The older Android profile this repo originally shipped (`app_version: 3.49.0`, `model: headless-cli`, `manufacturer: unknown`) is below the floor *and* obviously synthetic — re-enrolling against modern Duo will fail or get the device immediately stale-flagged. Keep these constants ahead of the floor.

2. **Fingerprint coherence.** Real Duo Mobile devices send a consistent platform + UA + model triplet, plus the standard UA. Earlier versions of this tool sent no UA at all, which is itself a fingerprint. Don't mix iOS profile fields with an Android model name or vice versa — Duo's anomaly detection (whatever it actually looks at) almost certainly notices incoherence.

The repo deliberately does not randomize the profile per enrollment. Two installs producing identical fingerprints is fine — lots of real users do too. Randomizing would just be one more thing to keep correlated.

## State files

```
~/.duo-headless/
├── key.pem          # RSA-2048 private key (mode 600)
├── response.json    # activation response: akey, pkey, customer_name, host
├── hotp_counter     # last HOTP counter used; updated under hotp_counter.lock
└── .venv/           # python venv with pycryptodome + requests
```

Set `DUO_HEADLESS_STATE` to keep the enrollment somewhere else, for example for a second Duo account.

Files are replaced atomically with mode 600, and `duo-headless` refuses a key, enrollment or counter that other users can access. `key.pem` is written only after Duo accepts the activation. A damaged `hotp_counter` is an error, not a restart from 0, because that would repeat codes Duo has already seen.

Loss of `key.pem` or `response.json` means re-enrollment. They are not recoverable from the server. **Do not back these up to public storage.** Do back them up somewhere private if you don't want to deal with re-enrolling every time you reinstall your OS.

## Linux only

All notification + sound paths assume libnotify (`notify-send`) and PulseAudio/PipeWire (`paplay`). Both are universal on modern Linux desktops; neither exists on macOS or Windows. The core push/approve protocol works anywhere Python + requests + pycryptodome do, but the UX features are Linux-only by design and we are not interested in porting them.
