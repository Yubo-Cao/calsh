# Enrollment

You're registering a new "Duo Mobile" device on your existing Duo account. The device just happens to be a Python script instead of an actual phone. Duo doesn't know or care.

## Prereqs

- An existing Duo account (e.g. issued by your university or employer).
- Access to your organization's Duo device-management portal — usually linked from the same prompt where you'd add a new phone. At Caltech the URL is `https://uw1.devicemanagement.duosecurity.com/frame/device-management/portal`.
- `zbarimg` installed locally for QR decoding: `sudo pacman -S zbar` (Arch/CachyOS) or `sudo apt install zbar-tools` (Debian/Ubuntu).
- The `duo-headless` CLI installed (run `./install.sh` from the repo root).

## Steps

1. **Open the device-management portal** in your browser. Click "Add a device" → choose **Duo Mobile** when asked what kind of device → follow through until you're shown an activation QR code.

2. **Screenshot the QR code.** Save it somewhere like `~/duo-qr.png`. Don't email it to yourself, don't put it in a chat, and definitely don't push it to a git repo. The QR encodes a one-shot activation URL; anyone with it can register a device under your account before you do.

3. **Activate the headless device**:

   ```
   duo enroll --qr ~/duo-qr.png
   ```

   Optional: `--device-name "Yubo's iPad"` to customise the label that shows up in your Duo portal and in SSH/web prompts that list devices. Default is `iPad` (matches the iOS profile we send). Pick something innocuous — if your name says "Linux Headless" in big letters, you're advertising "this is a script" to anyone reviewing your account.

   Under the hood, `duo enroll` registers as **Duo Mobile 4.107.0 on iOS 18.5** (above Duo's enforced 4.85.0 floor from Feb 2026). If you re-enroll a few months from now, check whether the constants at the top of `bin/duo-headless` need bumping.

   On success you'll see something like:

   ```
   QR -> https://m-XXXXXXXX.duosecurity.com/activate/CODE
   activating against api-XXXXXXXX.duosecurity.com ...
   OK  pkey=...  customer=California Institute of Technology
   state -> /home/yubo/.duo-headless
   ```

4. **Delete the QR screenshot.** It's one-shot; reusing it won't work, but no reason to leave it on disk.

5. **Pick a recognizable name** for the device in the Duo portal. The default name some portals assign is opaque. Rename it to something like "Linux headless" so you (and any security-review human looking at your account) can tell at a glance what it is. Honesty here is cheap and useful.

6. **Verify** with `duo status`:

   ```
   host:     api-XXXXXXXX.duosecurity.com
   pkey:     DPOYXXXXXXXXXXXXXXXX
   customer: California Institute of Technology
   hotp_secret present: True
   ```

## Re-enrollment

If you lose `~/.duo-headless/key.pem` or `response.json`, or you removed the device from the portal, the existing state is dead and you need to re-enroll from scratch:

```
rm -f ~/.duo-headless/{key.pem,response.json,hotp_counter}
# (Optional: rm -rf ~/.duo-headless/.venv if you want a clean install too)
# Then go through steps 1-6 again.
```

The private key is generated fresh on each enroll. There's no recovery path other than re-enrollment.

## Multiple devices

You can run `duo-headless` on more than one machine, but each enrollment is a separate Duo device. Don't try to copy `~/.duo-headless/` between machines — the private key is per-device and the pkey is what Duo uses to identify the device.

If you want a single canonical "Linux headless" device shared across machines, copy `key.pem` and `response.json` together (they're paired). Be aware that two machines polling the same device simultaneously will race for each pending push, which is harmless but noisy. `duo passcode` does need care: the machines must not use the same counter value. See [`examples/shared-counter`](../examples/shared-counter/README.md).

## Old activation-URL form

Old Duo QRs used the `CODE-base64host` format (no `https://`). Pass that string directly to `duo enroll` instead of `--qr`:

```
duo enroll 'XXXXXX-YXBpLWFiYzEyMzQ1LmR1b3NlY3VyaXR5LmNvbQ=='
```

Newer Universal Prompt QRs encode an `https://m-XXXX.duosecurity.com/activate/CODE` URL; the CLI handles both forms automatically when you use `--qr`.
