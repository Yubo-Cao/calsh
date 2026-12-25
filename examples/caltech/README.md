# Caltech HPC integration

`calsh` is a thin, opinionated wrapper that gives you a one-command path into the Caltech Resnick HPC login host with the Duo step handled silently.

## Prereqs

1. **A Caltech HPC account** with key-based SSH set up (`~/.ssh/id_ed25519`, public key uploaded to your `~/.ssh/authorized_keys` on the login host).
2. **An `ssh caltech` alias** in your `~/.ssh/config`. Copy [`ssh_config.sample`](ssh_config.sample) and edit `YOUR_UID`.
3. **The `duo-headless` CLI installed and enrolled** — see the [top-level README](../../README.md) and [docs/ENROLLMENT.md](../../docs/ENROLLMENT.md).
4. **The headless device in your Duo menu.** It is the push entry without a phone number; its position does not matter:
   ```
   Duo two-factor login for your-uid
   Enter a passcode or select one of the following options:
    1. Duo Push to XXX-XXX-XXXX     (your real phone — manual tap)
    2. Duo Push to iOS              (headless device — handled by calsh)
   ```
   `SSH_DUO_OPTION=N` forces a specific entry.

## Install

`calsh` is a single bash script. Either symlink it onto your `PATH`:

```
ln -s "$PWD/examples/caltech/calsh" ~/.local/bin/calsh
```

…or run it in place: `bash examples/caltech/calsh ...`.

## Use

```
calsh                                # interactive shell on login.hpc.caltech.edu
calsh 'squeue -u $USER'              # one-off remote command
calsh -L 8888:localhost:8888         # port forward, any ssh flags work
calsh -t hpc-89-37.cm.cluster htop   # passes through to ssh
```

The first invocation in a window triggers a Duo push that `duo-approve` handles in the background; subsequent invocations within `ControlPersist` reuse the existing channel and skip Duo entirely. `calsh` checks `ssh -O check caltech` up-front and exec's straight to ssh (`ControlMaster=no`) when a master is alive — no `duo-approve` spawn, no Duo API hits, just the multiplexed connection.

### Minimizing Duo invocations on SSH

Four small OpenSSH practices make the difference between **one push per day** and hammering Duo by accident:

1. **Ensure the `ControlPath` parent directory exists (`chmod 700`).** OpenSSH **silently** falls back to non-multiplexed mode when it can't create the socket file's parent — no warning, no error, just a fresh Duo push on every invocation. `calsh` runs `mkdir -p -m 700` automatically; plain `ssh` does not:
   ```
   mkdir -p -m 700 ~/.ssh/cm
   ```
2. **Serialize cold master creation with `flock`.** If several terminals, editor tasks, or scripts run `calsh` at the same time before a master exists, they would otherwise all miss `ssh -O check` and fire N simultaneous Duo pushes. When `ControlPath` and `ControlPersist` are enabled, `calsh` takes an exclusive lock on `<ControlPath>.lock`, re-checks `ssh -O check`, starts one background master (`ssh -fN`), and lets every caller attach as a multiplexed client.
3. **Fail fast on dead TCP and rejected auth.** `ServerAliveInterval 15` + `ServerAliveCountMax 4` drops a half-open master ~60 s after a VPN reconnect or sleep instead of hanging clients for 20 minutes; `NumberOfPasswordPrompts 1` + `ConnectionAttempts 1` keeps OpenSSH from retrying keyboard-interactive auth and triggering back-to-back pushes on failure.
4. **Fail closed in automated channel clients.** Scripts or MCP/agent callers that expect an existing master should pass `-o ControlMaster=no -o BatchMode=yes -o ProxyCommand=false` so a vanished master returns an error instead of silently opening an unguarded MFA connection.

A useful sanity check:

```
$ ssh -O check caltech
Master running (pid=12345)        # ← good
# OR
Control socket connect(...): No such file or directory   # ← no master, will trigger Duo
```

`ControlPersist 24h` (or `yes` for forever) makes the master stick around across logouts so a single morning Duo push covers the whole day.

## How it works (one screen)

1. **Askpass**: runs `ssh caltech "$@"` with `SSH_ASKPASS` set to [`duo-askpass`](../../bin/duo-askpass) and `SSH_ASKPASS_REQUIRE=force`. OpenSSH routes the Duo "Passcode or option" menu through it without consuming stdin — so your TTY stays attached for the interactive shell.
2. **Menu**: `duo-askpass` answers with the push entry that has no phone number. If there is none, it answers nothing and the login fails instead of ringing your phone.
3. **Approver**: only then does it start one `duo-approve 60 2`, which approves a single push (or gives up after 60 s) and exits. SSH unblocks. No 24/7 polling.

Total latency added vs. plain `ssh`: ~2–4 s on the first connection of a session.

## ssh-alert.sh (heavier alternative)

For noninteractive commands where you want a desktop alert if the Duo step doesn't resolve, see [`ssh-alert.sh`](ssh-alert.sh). It answers the Duo menu the same way, gives the remote command an empty stdin (so use `calsh` for interactive shells), and falls back to `notify-send` after `SSH_ALERT_AFTER` seconds.

## Keep your phone enrolled

Your real phone is the fallback when the headless device is broken or your Duo account is in a weird state: `SSH_DUO_OPTION=1 calsh`. When something goes sideways at 2 a.m., a phone tap is what saves you.
