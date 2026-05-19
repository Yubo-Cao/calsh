# Caltech HPC integration

`calsh` is a thin, opinionated wrapper that gives you a one-command path into the Caltech Resnick HPC login host with the Duo step handled silently.

## Prereqs

1. **A Caltech HPC account** with key-based SSH set up (`~/.ssh/id_ed25519`, public key uploaded to your `~/.ssh/authorized_keys` on the login host).
2. **An `ssh caltech` alias** in your `~/.ssh/config`. Copy [`ssh_config.sample`](ssh_config.sample) and edit `YOUR_UID`.
3. **The `duo-headless` CLI installed and enrolled** — see the [top-level README](../../README.md) and [docs/ENROLLMENT.md](../../docs/ENROLLMENT.md).
4. **A second Duo Mobile device** registered to your Caltech Duo profile as **"Duo Push to Android"** — this is the headless one. The Caltech menu must show it as **option 2**:
   ```
   Duo two-factor login for your-uid
   Enter a passcode or select one of the following options:
    1. Duo Push to XXX-XXX-XXXX     (your real phone — manual tap)
    2. Duo Push to Android          (headless device — handled by calsh)
   ```
   If your menu has the headless device in a different slot, set `SSH_DUO_OPTION=N`.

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

The first invocation in a window triggers a Duo push that `duo-approve` handles in the background; subsequent invocations within `ControlPersist` reuse the existing channel and skip Duo entirely.

## How it works (one screen)

1. **Background approver**: forks a single `duo-approve 60 2` — bounded watcher that polls Duo only until the first pending push is approved (or 60 s elapse), then exits. No 24/7 polling.
2. **Askpass**: writes a one-line shell script that prints `2`, sets `SSH_ASKPASS_REQUIRE=force`, and runs `ssh caltech "$@"`. OpenSSH routes the Duo "Passcode or option" menu through the askpass helper without consuming stdin — so your TTY stays attached for the interactive shell.
3. The Caltech Duo server sees option 2 selected → emits a push to your headless device → the background approver POSTs `answer=approve` → SSH unblocks.

Total latency added vs. plain `ssh`: ~2–4 s on the first connection of a session.

## ssh-alert.sh (heavier alternative)

For noninteractive commands where you want a desktop alert if the Duo step doesn't resolve, see [`ssh-alert.sh`](ssh-alert.sh). It preseeds stdin with the Duo option (which breaks interactive shells, so use `calsh` for those), auto-spawns `duo-approve` on prompt detection, and falls back to `notify-send` after `SSH_ALERT_AFTER` seconds.

## Why option 2 ("Duo Push to Android") and not 1?

Option 1 is your real phone, which is the fallback when the headless device is broken or your Duo account is in a weird state. Keep option 1 working — when something goes sideways at 2 a.m., a phone tap is what saves you.
