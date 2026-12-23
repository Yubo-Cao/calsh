# Protocol notes

This is a brief, practical reference for the Duo v2 push protocol as implemented here. Not exhaustive, and not a spec — read the source if you need every detail.

## Credits

The protocol implementation is cribbed from three prior open-source projects:

- **[falsidge/ruo](https://github.com/falsidge/ruo)** (MIT) — the original "headless Duo Mobile" reference. Most of the activation + signing logic in `duo-headless` is a port of ruo's approach to a single-file `uv`-runnable Python script.
- **[revalo/duo-bypass](https://github.com/revalo/duo-bypass)** — additional protocol notes and attribute handling.
- **[JesseNaser/DuoBreak](https://github.com/JesseNaser/DuoBreak)** (AGPL-3.0) — pointed the way to HOTP passcode support (we reimplemented inline against RFC 4226 to keep the stdlib-only dep tree). Also shows a more current iOS-flavored activation User-Agent if you ever want to refresh ours.

If you find this repo useful, star theirs too. They did the protocol archaeology; we just packaged it.

## Activation

Modern Universal Prompt activation QRs encode a URL of the form:

```
https://m-XXXXXXXX.duosecurity.com/activate/CODE
```

where `XXXXXXXX` is your deployment's customer prefix (8 hex chars) and `CODE` is a one-shot activation token. The API host you'll talk to afterwards is the same domain with `m-` replaced by `api-`:

```
api-XXXXXXXX.duosecurity.com
```

The activation request itself is `POST /push/v2/activation/{CODE}` with form params describing the "device" — platform, version, model, language, etc. Duo doesn't validate these as a strict whitelist, but it *does* enforce a minimum `app_version` — Caltech's deployment switched on enforcement of "Duo Mobile 4.85.0 or higher" on 2026-02-02, and other institutions have followed. Activating with an `app_version` below the floor either fails outright or marks the device as immediately stale. Our defaults (`DUO_APP_VERSION`, `IOS_VERSION`, etc. at the top of `bin/duo-headless`) are pinned slightly ahead of the floor and need to be bumped whenever the floor moves — search for "DUO_APP_VERSION" to find the constants. The response includes `akey` (account key), `pkey` (device public key id), `customer_name`, and the `host` we'll use for subsequent requests.

We send `User-Agent: DuoMobileApp/<version> (arm64; iOS <ver>); Client: Foundation` on **every** request — activation, transactions, and reply. Real Duo Mobile sends one consistently, so the absence of a UA is itself a fingerprint.

Old-style QRs encoded `CODE-base64host` (no `https://`); the parser supports both forms.

## Signing

Every authenticated request is signed with the device's RSA-2048 private key using PKCS#1 v1.5 + SHA512. The signed message is:

```
<RFC 2822 date>\n<METHOD>\n<host (lowercased)>\n<path>\n<urlencoded query params>
```

The signature is base64-encoded and concatenated as `pkey:signature`, then the whole thing is base64-encoded again and prepended with `Basic ` for the `Authorization` header. The same RFC 2822 date goes in `x-duo-date`. See `Duo._sign` in `bin/duo-headless`.

## Polling

`GET /push/v2/device/transactions` returns any pending push challenges as a list of transaction objects. Each transaction has:

- `urgid` — the transaction ID we'll reference when answering.
- `attributes` — either a flat dict or a list of `{name, value}` objects depending on deployment. Common keys: `Application`, `HOST`, `Time`, `Username`.
- Verified-push fields — implementation varies; see `_extract_code` in the source for the keys we scan.

## Answering

`POST /push/v2/device/transactions/{urgid}` with `answer=approve` or `answer=deny`. The `txId` header echoes `urgid`. The response's `stat` field is `"OK"` on success. Errors are reported by type and HTTP status only, since the full message contains the request URL and with it your `akey`.

For verified push there are two sub-flows we support, and one open question:

1. **Number-match (code displayed on the device)** — Duo includes the code in the transaction payload. `_extract_code` finds it (scanning common key names like `code`, `verification_code`, `step_up_code`); we render it in the notification body. The user confirms it matches the originating site and clicks Approve. On approve, we POST `answer=approve` and include the detected code under several plausible parameter names (`txid_code`, `step_up_code`, `pin_data`, `verification_code`) — extras are ignored by the server, so this is safe defensiveness against deployment variation.

2. **Code-entry (code displayed on the originating site, user types it into the device)** — the transaction does *not* include the code (the whole security point is that the user must have access to the originating site to read it). In this flow, `--prompt-code` (set automatically by `duo listen`) opens a `kdialog`/`zenity` input box after the user clicks Approve. The user types the code from the browser; we POST `answer=approve` with that code under the same defensive set of parameter keys.

**Open question:** the exact parameter name Duo's server actually validates against may vary by deployment, and our defensive multi-key submission is best-effort. If your deployment rejects approved verified pushes, the first thing to check is which key your Duo backend expects — instrument `Duo.reply()` to print the params, capture a real verified-push response, and trim the param set accordingly. Patches welcome.

## Regions and customer prefixes

The `api-XXXXXXXX.duosecurity.com` hostname maps to a specific Duo region (us-east, us-west, eu, etc.). You don't need to think about this — it's baked into the activation URL — but it's why every machine that re-enrolls might end up with a slightly different host string in `response.json`.

## HOTP passcodes

`response.json` from activation includes `hotp_secret` — a 32-byte ASCII string used as the HMAC-SHA1 key for [RFC 4226](https://datatracker.ietf.org/doc/html/rfc4226) HOTP. `duo passcode` exposes this:

```python
def _hotp(secret_bytes, counter, digits=6):
    msg = struct.pack(">Q", counter)
    h = hmac.new(secret_bytes, msg, hashlib.sha1).digest()
    offset = h[-1] & 0x0f
    code = ((h[offset]     & 0x7f) << 24
            | (h[offset+1] & 0xff) << 16
            | (h[offset+2] & 0xff) <<  8
            | (h[offset+3] & 0xff))
    return str(code % (10 ** digits)).zfill(digits)
```

(Validated against RFC 4226 Appendix D test vectors and cross-checked with `pyotp`. No runtime dep beyond the stdlib.)

Counter is event-based, not time-based. We persist it locally at `~/.duo-headless/hotp_counter`; Duo's server tracks its own counter and accepts codes within roughly a 10-step lookahead window, so the two auto-resync as long as the local counter doesn't sprint ahead of the server. `--resync N` is the manual rewind.

A value is recorded before its code is printed, under a file lock. A crash can skip a value, which the lookahead window absorbs, but never repeats one. That holds on one machine; for several, see [`examples/shared-counter`](../examples/shared-counter/README.md).

## What's NOT supported

- **WebAuthn / Security Key auth flows** — totally different protocol.
- **Multiple accounts in one device** — the device is bound to one Duo account at enrollment time. Use a separate `DUO_HEADLESS_STATE` directory per account. (For multi-account, see [DuoBreak](https://github.com/JesseNaser/DuoBreak), which uses a password-encrypted vault.)

## Security caveats

The private key in `~/.duo-headless/key.pem` is the entirety of your headless device's identity. Anyone with that key can answer pushes as you. Treat it like an SSH private key:

- Mode 600 (the CLI enforces this).
- Never put it in a git repo.
- Never paste it into chat / email / a cloud notebook.
- If a backup, encrypt it (e.g., `age`, `gpg`, or just a passphrase-protected tar).
- If compromised, revoke the device in the Duo portal immediately, then re-enroll.

The headless device is, by design, less secure than a phone Duo app — there's no biometric prompt, no jailbreak detection that actually means anything, no out-of-band confirmation channel. We rely entirely on the user controlling access to the host. Don't run this on a shared machine.
