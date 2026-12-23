#!/usr/bin/env bash
# Example client for duo-counter. A starting point, not a supported tool.
#
#   client-example.sh sync              once per machine, before the first hotp
#   client-example.sh hotp              next Duo passcode, safe across machines
#   client-example.sh totp LABEL < seed TOTP code no other machine has used
#
# DUO_COUNTER is the command that reaches the server, for example
#   DUO_COUNTER="ssh vps .local/libexec/duo-counter"
# totp needs oathtool and a base32 seed on stdin (never as an argument, where
# `ps` would show it).
set -euo pipefail

read -ra server <<< "${DUO_COUNTER:?set DUO_COUNTER, see README.md}"
id() { printf %s "$1" | sha256sum | cut -c1-32; }

number() {   # number ACTION ID FLOOR: one integer, or a non-zero exit
    local value
    value=$(timeout 15 "${server[@]}" "$@" </dev/null) || return 1
    [[ "$value" =~ ^[0-9]+$ ]] && echo "$value"
}

hotp_id() {
    local pkey
    pkey=$(duo status | awk '$1 == "pkey:" {print $2}')
    [[ -n "$pkey" ]] || { echo "this machine is not enrolled" >&2; exit 1; }
    id "duo:$pkey"
}
hotp_floor() { cat "${DUO_HEADLESS_STATE:-$HOME/.duo-headless}/hotp_counter" 2>/dev/null || echo 0; }

case "${1:-}" in
sync)
    device=$(hotp_id)
    number sync "$device" "$(hotp_floor)" ;;
hotp)
    device=$(hotp_id)
    # Fail closed: a guessed counter can collide with another machine's.
    next=$(number reserve "$device" "$(hotp_floor)") || {
        echo "counter server unavailable; no passcode generated" >&2; exit 1; }
    duo passcode --resync $((next - 1)) 2>/dev/null ;;
totp)
    device=$(id "totp:${2:?usage: totp LABEL < seed}")
    now=$(date +%s)
    # The earliest step worth using: this one, unless it is about to expire.
    want=$(( (now + 4) / 30 ))
    # Fail open: the clock supplies a new step anyway, so the worst case is
    # the single-machine behaviour.
    step=$(number reserve "$device" $((want - 1))) || {
        echo "counter server unavailable; using the local clock only" >&2; step=$want; }
    if (( step > want + 4 )); then
        echo "step $step is $((step - want)) steps ahead; is a clock wrong?" >&2; exit 1
    fi
    while (( $(date +%s) / 30 < step )); do sleep 0.5; done
    oathtool --totp --base32 --now "@$((step * 30))" - ;;
*)
    sed -n '4,6s/^# *//p' "$0" >&2; exit 2 ;;
esac
