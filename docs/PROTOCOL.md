# Protocol notes

This is a brief, practical reference for the Duo v2 push protocol as implemented here. Not exhaustive, and not a spec — read the source if you need every detail.

## Credits

The protocol implementation is cribbed from two prior open-source projects:

- **[falsidge/ruo](https://github.com/falsidge/ruo)** (MIT) — the original "headless Duo Mobile" reference. Most of the activation + signing logic in `duo-headless` is a port of ruo's approach to a single-file `uv`-runnable Python script.
- **[revalo/duo-bypass](https://github.com/revalo/duo-bypass)** — additional protocol notes and attribute handling.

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

The activation request itself is `POST /push/v2/activation/{CODE}` with form params describing the "device" — Android version, model, language, etc. Duo doesn't seem to validate these; reasonable-looking defaults work. The response includes `akey` (account key), `pkey` (device public key id), `customer_name`, and the `host` we'll use for subsequent requests.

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

`POST /push/v2/device/transactions/{urgid}` with `answer=approve` or `answer=deny`. The `txId` header echoes `urgid`. The response's `stat` field is `"OK"` on success.

For verified push (the 3-digit number challenge), we currently send the same `answer=approve` and display the code via desktop notification so the user can confirm it matches what they see on the originating site. The protocol may also expect the code in the response body for fully-verified flow; this is best-effort and may need tweaking against specific deployments. Patches welcome.

## Regions and customer prefixes

The `api-XXXXXXXX.duosecurity.com` hostname maps to a specific Duo region (us-east, us-west, eu, etc.). You don't need to think about this — it's baked into the activation URL — but it's why every machine that re-enrolls might end up with a slightly different host string in `response.json`.

## What's NOT supported

- **WebAuthn / Security Key auth flows** — totally different protocol.
- **HOTP fallback** — `response.json` contains `hotp_secret`, but the CLI doesn't currently expose generating offline codes from it. A 20-line patch away if someone wants it.
- **Multiple accounts in one device** — the device is bound to one Duo account at enrollment time. Re-enroll if you switch.

## Security caveats

The private key in `~/.duo-headless/key.pem` is the entirety of your headless device's identity. Anyone with that key can answer pushes as you. Treat it like an SSH private key:

- Mode 600 (the CLI enforces this).
- Never put it in a git repo.
- Never paste it into chat / email / a cloud notebook.
- If a backup, encrypt it (e.g., `age`, `gpg`, or just a passphrase-protected tar).
- If compromised, revoke the device in the Duo portal immediately, then re-enroll.

The headless device is, by design, less secure than a phone Duo app — there's no biometric prompt, no jailbreak detection that actually means anything, no out-of-band confirmation channel. We rely entirely on the user controlling access to the host. Don't run this on a shared machine.
