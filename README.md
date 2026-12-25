# calsh

> One-command SSH into Caltech HPC with the Duo step handled silently. Built on a generalist headless-Duo-Mobile CLI for Linux, with desktop notifications and verified-push (number challenge) support.

![calsh: SSH through Duo, your phone stays in your pocket](docs/assets/cover.png)

If you SSH into a Duo-protected host a dozen times a day, [calsh](examples/caltech/calsh) is what you want.

---

## What this is

A small toolkit that turns your Linux desktop into a registered Duo Mobile device. Once enrolled (5 minutes, see [`docs/ENROLLMENT.md`](docs/ENROLLMENT.md)), Duo pushes for your account can be approved by your laptop instead of your phone:

- **`calsh`** — Caltech HPC SSH wrapper. The headline command.
- **`duo`** — generalist Linux desktop wrapper. Subcommands: `listen` (interactive notifier), `approve`, `deny`, `passcode` (HOTP code generator for "type the code" prompts), `status`, `enroll`.
- **`duo-approve`** — bounded single-shot auto-approver, the building block under `calsh` and similar SSH wrappers.
- **`duo-askpass`** — answers ssh's Duo menu with the headless device, never a phone, then starts `duo-approve`.
- **`duo-headless`** — the Python CLI that speaks Duo's v2 push protocol.

It is **not a daemon.** It is bounded and on-demand. See [why](examples/systemd/README.md).

## Demo

![Terminal recording: duo status, calsh running squeue after a cold login, and duo passcode](docs/assets/demo.gif)

<sub>Real tool output, recorded against the [fake Duo server](tests/fake_duo.py) used by the tests; the SSH login is simulated.</sub>

**It answers the menu, not a position in it.** The order of a Duo menu changes when you add or remove a device, so a fixed "option 2" can end up calling your phone. `calsh` picks the push entry that has no phone number, and answers nothing if there isn't one:

```
 1. Duo Push to XXX-XXX-1234
 2. Phone call to XXX-XXX-1234
 3. Duo Push to iOS               <- this machine
```

**Generalist desktop UX, any Duo deployment:**

```
$ duo listen
watching api-XXXXXXXX.duosecurity.com for 300s (poll every 2.0s, mode=interactive)
```

…then a system notification pops up showing the requesting service, host, and (for verified push) the 3-digit code, with Approve / Deny buttons. Click Approve → login goes through.

**Verified push — both flavors:**

Duo has two verified-push variants. `duo listen` handles both:

1. **Code shown on the device (number-match)** — the push includes a 3-digit code; the notification body renders it boldly so you can confirm it matches the originating site before clicking Approve:

   > **Code: 447**
   > app: Caltech HPC
   > host: login.hpc.caltech.edu

2. **Code typed into the device** — the originating site shows the code, you have to enter it. On Approve, a `kdialog` / `zenity` input box pops up:

   > Enter the code shown by *Caltech HPC* on the originating site:
   > [          ] [Cancel] [OK]

   You read the code off the browser, type it in, hit OK. `duo listen` POSTs `approve` with the code under the right Duo parameter names. Cancel → deny.

You can also bypass the prompt with `duo approve --code 447` if you already know it.

**HOTP passcode (for "type a code" prompts):**

Some Duo prompts ask you to type a 6-digit code instead of (or in addition to) approving a push — older SSH banners, the "Passcode" option on the Universal Prompt, web logins where push is unavailable, etc. The activation response already gives us the HMAC secret for HOTP; `duo passcode` exposes it:

```
$ duo passcode
447293
counter=12; Duo accepts a window of ~10 codes ahead, so a missed code auto-resyncs the next time you authenticate
```

Counter is persisted in `~/.duo-headless/hotp_counter`. If it drifts ahead of the server (you generated codes without using them and then generated >10 more), `duo passcode --resync N` rewinds the local counter. `--peek` shows the next code without advancing. Updates are locked and atomic, so two terminals never hand out the same code. For the same secret on several *machines*, [`examples/shared-counter`](examples/shared-counter/README.md) has a small self-hosted counter server for HOTP and TOTP, if you are willing to wire it in yourself.

**Approve only the login you expect:**

`duo-approve` answers one push and exits. To make it ignore everything except one service, pass `--expect-host` or `--expect-app`; anything else stays pending:

```
duo-approve 60 2 --expect-host login.example.edu
```

## Install

```
git clone https://github.com/Yubo-Cao/calsh ~/projects/calsh
cd ~/projects/calsh
./install.sh
```

`install.sh` will:
- Symlink `bin/duo`, `bin/duo-approve`, `bin/duo-askpass`, `bin/duo-headless` into `~/.local/bin/`.
- Symlink `examples/caltech/calsh` into `~/.local/bin/` (only if `--with-caltech` or you say yes when prompted).
- Create `~/.duo-headless/.venv` and install `pycryptodome` + `requests` into it.

Then enroll the device — see [`docs/ENROLLMENT.md`](docs/ENROLLMENT.md).

## Requirements

- **Linux desktop.** This project is Linux-only by design — the UX leans on `notify-send` (libnotify), `paplay`, and standard XDG dirs. The core protocol logic works anywhere Python does, but we don't support or test on macOS or Windows.
- **Python 3.11+**, with `pip` available.
- **OpenSSH client.** (You probably already have this.)
- **`zbarimg`** for QR decoding during enrollment (`pacman -S zbar` / `apt install zbar-tools`).
- **`notify-send` from libnotify ≥ 0.7.9** if you want desktop notifications. Older versions lack the `-A` action-button support that `duo listen` uses.
- An existing **Duo Mobile account** that lets you self-enroll additional devices via a device-management portal.

## Why on-demand, not a daemon

Earlier iterations of this tool ran as a systemd user service polling Duo every 5 seconds, 24/7. The Duo account got flagged and disabled after roughly three weeks of that. Detail in [`examples/systemd/README.md`](examples/systemd/README.md).

The current architecture polls only when you've actually triggered an auth event — typing `calsh`, running `duo listen` before clicking a login button, etc. Total request volume against Duo's endpoint becomes proportional to your actual login activity, which is what a real Duo Mobile device generates. No flagging, no spam, no risk to the account.

## Reducing Duo invocations (SSH + Browser)

Even with on-demand approval, minimizing how often Duo is invoked at all is the best defense against rate limits and anomaly flags:

- **SSH (`examples/caltech/`):** Keep a single multiplexed `ControlMaster` alive for `ControlPersist 24h`, serialize cold master startup with `flock` + a post-lock `ssh -O check` so concurrent terminals/scripts fire **one** push instead of N, use `ServerAliveInterval 15` / `ServerAliveCountMax 4` so dead masters clear in ~1 min, and set `NumberOfPasswordPrompts 1` / `ConnectionAttempts 1` so failed handshakes never loop pushes. Automated channel clients should fail closed with `-o ControlMaster=no -o BatchMode=yes -o ProxyCommand=false`.
- **Browser (`examples/browser-login-keeper/`):** Register a **1Password passkey** in your Duo Device Management portal and answer Duo Universal Prompt via WebAuthn passkey + *Trust this browser* instead of Duo Push or `duo passcode`. [`examples/browser-login-keeper/`](examples/browser-login-keeper/README.md) works against any standard Chrome / Chromium started with `--remote-debugging-port=9222` (no custom browser build, zero npm dependencies), handles background-tab 1Password OOPIF quirks without stealing focus, cuts browser Duo Mobile / HOTP calls to **zero** when 1Password is unlocked, and falls back to `duo passcode` only when passkey is unavailable.

## Security

Treat `~/.duo-headless/key.pem` like an SSH private key. Anyone with it can answer Duo pushes as you. Detailed caveats in [`docs/PROTOCOL.md`](docs/PROTOCOL.md#security-caveats).

This tool weakens your 2FA posture compared to a phone with biometric prompts — a logged-in attacker on your laptop can now approve Duo pushes without touching your phone. That's the trade-off you're making for the convenience. Don't run this on a shared machine, and don't run it on a machine you wouldn't trust with your SSH keys.

If your employer or institution forbids unofficial Duo clients, **respect that** — this is for your own device on your own account, with whatever institutional policy applies on top.

## Layout

```
calsh/
├── README.md                — you are here
├── LICENSE                  — MIT
├── install.sh               — one-shot installer
├── bin/                     — generic, install-target
│   ├── duo                  — desktop wrapper (listen/approve/deny/status/enroll)
│   ├── duo-approve          — single-shot bounded approver
│   ├── duo-askpass          — picks the headless device in ssh's Duo menu
│   └── duo-headless         — Python CLI (v2 push protocol)
├── examples/
│   ├── browser-login-keeper/ — stock Chrome/Chromium CDP keeper (1Password passkey-first for Duo, passcode fallback)
│   ├── caltech/             — Caltech HPC integration
│   │   ├── calsh            — the ergonomic SSH wrapper (ControlMaster + flock serialization)
│   │   ├── ssh-alert.sh     — heavier alt with desktop-alert fallback
│   │   ├── ssh_config.sample
│   │   └── README.md
│   ├── shared-counter/      — optional: share HOTP/TOTP numbers across machines
│   └── systemd/             — "we deliberately don't ship a daemon"
│       └── README.md
├── tests/                   — end-to-end tests against a fake Duo server
└── docs/
    ├── assets/              — cover, demo, and the script that renders them
    ├── ARCHITECTURE.md      — the pieces and why they're shaped this way
    ├── ENROLLMENT.md        — first-time setup walkthrough
    └── PROTOCOL.md          — Duo v2 push protocol notes + credits
```

## Credits

Protocol implementation owes a lot to:
- [falsidge/ruo](https://github.com/falsidge/ruo) (MIT) — original headless Duo Mobile reference.
- [revalo/duo-bypass](https://github.com/revalo/duo-bypass) — protocol notes and attribute handling.

If you like this repo, star theirs too. They did the protocol archaeology.

## Contributing

Run the Python tests with `uv run --no-project --with pytest --with pycryptodome --with requests pytest` (needs `openssl` and `curl`, plus `oathtool` for the TOTP test), and the browser keeper tests with `node --test examples/browser-login-keeper/tests/test_keeper.mjs`. Neither suite contacts Duo.

Issues and PRs welcome, especially:

- Verified-push response handling for deployments where the current `answer=approve` flow gets rejected because it expects the code in the response body.
- Support for non-Caltech `examples/` (other universities, employer deployments). Drop a parameterized `calsh`-equivalent in `examples/<your-org>/` and document it.
- Wayland-native notification quirks (some compositors don't propagate `-A` clicks back to stdout cleanly).

## License

MIT. See [LICENSE](LICENSE).
