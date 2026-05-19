#!/usr/bin/env bash
# ssh-alert.sh — run `ssh caltech` (or any host), preselecting the headless
# Android Duo device when Caltech shows the interactive menu. By default the
# desktop alert is prompt-aware: it fires only if a Duo/passcode prompt is
# actually seen, OpenSSH has not reported a completed login, and the prompt
# remains unresolved long enough. This avoids spurious notifications for normal
# remote commands that simply take a while after auth succeeds.
#
# Usage (same CLI as ssh):
#   ssh-alert.sh caltech 'cmd'
#   ssh-alert.sh hpc-89-37.cm.cluster 'cmd'
#
# Env:
#   SSH_ALERT_AFTER  — seconds after Duo prompt detection before alert (default 45)
#   SSH_ALERT_MODE   — duo | timeout | off (default: duo)
#                      duo: alert only after seeing a Duo prompt
#                      timeout: old duration-only behavior
#                      off: never alert
#   SSH_DUO_OPTION   — Duo menu option to preseed (default 2 = Android)
#   SSH_DUO_APPROVE  — set to 0 to skip auto-spawning duo-headless watch when a
#                      Duo prompt is detected with option 2 (default 1)
#   SSH_ALERT_CMD    — extra command to run when alerting (default: "")
#   SSH_ALERT_NOTIFY — set to 0 to skip notify-send/audio (default 1)
#   SSH_ALERT_COOLDOWN — minimum seconds between desktop alerts (default 300)
#   SSH_ALERT_DETACH_TTY — detach ssh from local TTY for preseed experiments (default 0)
#   SSH_ALERT_ASKPASS — set to 0 to disable non-TTY askpass preselection (default 1)
#
# Exit code: passthrough from ssh.

set -uo pipefail

ALERT_AFTER=${SSH_ALERT_AFTER:-45}
ALERT_MODE=${SSH_ALERT_MODE:-duo}
DUO_OPTION=${SSH_DUO_OPTION:-2}
DETACH_TTY=${SSH_ALERT_DETACH_TTY:-0}
USE_ASKPASS=${SSH_ALERT_ASKPASS:-1}
ALERT_COOLDOWN=${SSH_ALERT_COOLDOWN:-300}
prompt_log=$(mktemp -t caltech-ssh-alert.XXXXXX)
debug_log=$(mktemp -t caltech-ssh-debug.XXXXXX)
askpass=""
alert_stamp="${XDG_RUNTIME_DIR:-/tmp}/caltech-ssh-alert-${UID}.stamp"

_alert() {
    local msg="$1"
    local now last=0
    now=$(date +%s)
    if [[ -r "$alert_stamp" ]]; then
        read -r last < "$alert_stamp" || last=0
    fi
    if (( now - last < ALERT_COOLDOWN )); then
        return 0
    fi
    printf '%s\n' "$now" > "$alert_stamp" 2>/dev/null || true
    if [[ "${SSH_ALERT_NOTIFY:-1}" != "0" ]]; then
        notify-send -u critical -a "claude-hpc" "Caltech HPC Duo" "$msg" 2>/dev/null || true
        for snd in \
            /usr/share/sounds/freedesktop/stereo/bell.oga \
            /usr/share/sounds/freedesktop/stereo/message.oga \
            /usr/share/sounds/sound-icons/prompt.wav
        do
            [[ -r "$snd" ]] && { paplay "$snd" 2>/dev/null || true; break; }
        done
    fi
    [[ -n "${SSH_ALERT_CMD:-}" ]] && eval "$SSH_ALERT_CMD" || true
}

# Seed stdin with "2\n" so a stalled Duo prompt picks the headless Android
# device (option 2 in the Caltech menu). When this watcher first sees a Duo
# prompt below, it spawns a single bounded `duo-headless watch` to approve
# that one pending push, then exits — no always-on daemon. Option 1 still
# routes to the user's iOS phone (manual tap). If Duo is cached, the remote
# shell ignores the stray "2".
ssh_cmd=(ssh -vv -E "$debug_log")
if [[ "$USE_ASKPASS" = "1" ]]; then
    askpass=$(mktemp -t caltech-ssh-askpass.XXXXXX)
    cat > "$askpass" <<'EOF'
#!/usr/bin/env sh
printf '%s\n' "${SSH_DUO_OPTION:-2}"
EOF
    chmod 700 "$askpass"
    ssh_cmd=(
        env
        "DISPLAY=${DISPLAY:-:0}"
        "SSH_ASKPASS=$askpass"
        "SSH_ASKPASS_REQUIRE=force"
        "SSH_DUO_OPTION=$DUO_OPTION"
        "${ssh_cmd[@]}"
    )
fi
if [[ "$DETACH_TTY" = "1" ]] && command -v setsid >/dev/null 2>&1; then
    setsid -w "${ssh_cmd[@]}" "$@" <<< "$DUO_OPTION" 2> >(tee "$prompt_log" >&2) &
else
    "${ssh_cmd[@]}" "$@" <<< "$DUO_OPTION" 2> >(tee "$prompt_log" >&2) &
fi
ssh_pid=$!

(
    case "$ALERT_MODE" in
        off)
            exit 0
            ;;
        timeout)
            sleep "$ALERT_AFTER"
            if kill -0 "$ssh_pid" 2>/dev/null; then
                _alert "Caltech HPC SSH still running >${ALERT_AFTER}s"
            fi
            ;;
        duo)
            duo_seen_at=0
            approver_spawned=0
            while kill -0 "$ssh_pid" 2>/dev/null; do
                if grep -Eiq \
                    'Authenticated to |Entering interactive session|mux_client_request_session: master session id' \
                    "$debug_log"; then
                    exit 0
                fi
                if [[ "$duo_seen_at" -eq 0 ]] && grep -Eiq \
                    'Duo two-factor login|Enter a passcode|Passcode or option' \
                    "$prompt_log"; then
                    duo_seen_at=$(date +%s)
                    # On first prompt detection, spawn a single bounded watcher
                    # to approve this one push. This replaces the old always-on
                    # duo-headless.service daemon — polling is now strictly
                    # gated on a real prompt window, not 24/7. Option 1 (phone)
                    # gets no auto-approver; user taps manually.
                    if [[ "$approver_spawned" -eq 0 \
                          && "${SSH_DUO_APPROVE:-1}" != "0" \
                          && "$DUO_OPTION" = "2" \
                          && -x "$HOME/.local/bin/duo-approve" \
                          && -r "$HOME/.duo-headless/response.json" ]]; then
                        SSH_DUO_QUIET=1 "$HOME/.local/bin/duo-approve" \
                            "$ALERT_AFTER" 2 \
                            >>"$debug_log" 2>&1 &
                        approver_spawned=1
                    fi
                fi
                if [[ "$duo_seen_at" -ne 0 ]]; then
                    now=$(date +%s)
                    if (( now - duo_seen_at >= ALERT_AFTER )); then
                        _alert "Caltech HPC Duo prompt unresolved >${ALERT_AFTER}s; Android push may need attention"
                        exit 0
                    fi
                fi
                sleep 1
            done
            ;;
        *)
            echo "ssh-alert.sh: invalid SSH_ALERT_MODE=$ALERT_MODE (use duo, timeout, or off)" >&2
            ;;
    esac
) &
watcher_pid=$!
trap 'kill $watcher_pid 2>/dev/null || true; rm -f "$prompt_log" "$debug_log" "$askpass"' EXIT

wait "$ssh_pid"
rc=$?
if [[ "$rc" -ne 0 && -s "$debug_log" ]]; then
    echo "ssh-alert.sh: ssh exited with rc=$rc; debug tail follows" >&2
    tail -40 "$debug_log" >&2 || true
fi
exit "$rc"
