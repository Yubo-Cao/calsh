# Why this repo doesn't ship a systemd service

The original version of this tool ran as a systemd user service that polled `/push/v2/device/transactions` every 5 seconds, 24/7, and auto-approved any pending push. It worked great for about three weeks, then the Duo account got flagged and disabled. We don't recommend you repeat the experiment.

## What an always-on poller looks like to Duo

Duo's transaction endpoint expects sporadic requests — one per actual login attempt. A real Duo Mobile device on a real phone polls only when the app is foregrounded or push wakes the OS, plus brief background fetches. A headless device hammering it every 5 s sticks out as anomalous within hours.

We don't have a published policy from Duo on this; the empirical observation is:

- Every 5 s polling, 24/7, on a "Duo Push to Android" device → account flagged in roughly 3 weeks.
- On-demand single-shot polling tied to actual logins (a few requests per real login, then silent) → indistinguishable from a normal device, no problems.

## What this repo recommends instead

| Use case | Tool | Polling shape |
|---|---|---|
| You initiated a login and want it auto-approved | `duo-approve` (one-shot, bounded) | A few requests over ~60 s, then exits |
| You want to see and decide on each push as it arrives | `duo listen` (interactive, bounded) | A few requests over ~5 min, then exits |
| You're scripting around a known event | `duo approve` / `duo deny` | One request, exits |

All three are **explicitly invoked** — by you, by `calsh`, by `ssh-alert.sh`. None of them run when you're not actively logging in somewhere.

## "But I really want a service…"

If you have a use case the on-demand model doesn't cover (e.g. a long-running automation that needs to absorb pushes at unpredictable times), think hard before reaching for a daemon. Most "I need a service" cases are solved by:

1. **Wrap the trigger**: whatever process initiates the auth can spawn `duo-approve` as a sibling. This is how `calsh` and `ssh-alert.sh` work.
2. **Longer poll interval**: if you truly need always-on, use 60–120 s intervals, not 5 s. Lower volume, less anomalous.
3. **Accept manual taps**: the headless device is a luxury, not a requirement. Failing back to your phone is fine.

If after all that you still want a daemon, `duo-headless daemon --interval 60` is provided as an unsupported, anti-recommended subcommand. It prints a warning to stderr on startup. You have been warned.
