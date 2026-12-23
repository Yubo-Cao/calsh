# Sharing codes across machines

You only need this if **several machines generate codes from the same secret**. One machine, or one Duo enrollment per machine, works without it.

Two kinds of code break when two machines pick the same number:

| | The number is | If two machines use the same one |
|---|---|---|
| **HOTP** (`duo passcode`) | a counter | the second code is rejected, and the counters drift apart |
| **TOTP** (authenticator-app codes) | the 30-second time step | a server with replay protection rejects the second code, and may count it as a failed login |

A lock on one machine can't prevent that. `duo-counter` is a small program on one host that hands out each number once. Your machines ask it for a number over SSH and compute the code themselves.

**What you get here:** the server, a deploy script, and an example client. calsh does not call any of it for you: connecting it to your own login scripts is up to you.

## What the server knows

Only integers, filed under a hash you choose. Seeds, keys and codes never leave the machine that uses them. Someone who takes over the host can make your logins fail, but can't log in.

It is one standard-library Python file, needs no root, and is not a daemon.

## Set up

1. Install it on a host that all your machines can reach over SSH without a prompt:

   ```
   ./deploy.sh vps
   ```

2. Tell each machine how to reach it:

   ```
   export DUO_COUNTER="ssh vps .local/libexec/duo-counter"
   ```

3. For HOTP, copy `key.pem` and `response.json` to each machine ([details](../../docs/ENROLLMENT.md#multiple-devices)). Then run this on **every** machine before any of them asks for a code, so the server starts above the highest counter already used:

   ```
   ./client-example.sh sync
   ```

4. Get codes:

   ```
   ./client-example.sh hotp
   pass show cluster/totp-seed | ./client-example.sh totp cluster
   ```

   From then on, don't call plain `duo passcode` on these machines. It only knows the local counter.

### Limit the SSH key

Give each machine a key that can do nothing but ask for numbers. In `~/.ssh/authorized_keys` on the host:

```
restrict,command=".local/libexec/duo-counter $SSH_ORIGINAL_COMMAND" ssh-ed25519 AAAA... laptop
```

The path is now fixed on the server side, so the client uses `DUO_COUNTER="ssh vps"`. This needs a login shell of `sh` or `bash` on the host.

## Protocol

```
duo-counter reserve ID FLOOR   take max(current, FLOOR) + 1 and record it
duo-counter sync ID FLOOR      raise the counter to at least FLOOR
duo-counter peek ID FLOOR      show what reserve would return
duo-counter status ID          show the last number handed out
```

Each prints one integer. Any other output, or a non-zero exit, means no number was allocated. Counters never go down. If a reply is lost, that number is skipped, never reused.

`ID` is 32-64 lowercase hex characters. Hash a *name* (`duo:<pkey>`, `totp:cluster`), never the secret itself. Every machine must use the same name.

`FLOOR` is the highest number the client knows is used.

## Writing your own client

**HOTP: fail closed.** `FLOOR` is the local `hotp_counter`. Reserve `N`, then run `duo passcode --resync N-1`, which prints code `N`. If the server is unreachable, produce no code: a guess can collide with another machine.

**TOTP: fail open.** The number is the time step, `unix_time / 30`.

1. Use `FLOOR = step - 1`, so an idle counter returns the current step. If the step has only a few seconds left, use `FLOOR = step`.
2. The result may be a future step, because another machine took this one. Wait until the clock reaches it.
3. Compute the code for *that step*, not for "now".
4. If the server is unreachable, use the local clock. You lose coordination between machines, not the login.

The example leaves these to you:

- With the server down, two processes on one machine can still pick the same TOTP step. Add a local lock if that matters.
- A client with a fast clock pushes the TOTP counter into the future, and every machine then waits. The example refuses to wait more than a few steps. To recover, delete that `<ID>.counter` file on the host. This is safe for TOTP only: **never delete a HOTP counter.**
- Codes used outside your client, such as from a phone app, are not coordinated.
