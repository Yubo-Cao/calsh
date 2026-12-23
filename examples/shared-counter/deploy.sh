#!/usr/bin/env bash
# Install duo-counter on the host that will own the counters.
#
# Usage: ./deploy.sh HOST     (HOST is anything `ssh` accepts; no root needed)
set -euo pipefail

host="${1:?usage: deploy.sh HOST}"
source_file="$(cd "$(dirname "$0")" && pwd)/duo-counter"

# Runs under sh on HOST; the program arrives on stdin.
ssh "$host" 'exec sh -euc '\''
    command -v python3 >/dev/null || { echo "python3 is missing" >&2; exit 1; }
    mkdir -p "$HOME/.local/libexec"
    staged=$(mktemp "$HOME/.local/libexec/.duo-counter.XXXXXX")
    trap "rm -f \"$staged\"" EXIT
    cat > "$staged"
    chmod 755 "$staged"
    mv -f "$staged" "$HOME/.local/libexec/duo-counter"
'\''' < "$source_file"

# Prove that it answers, not just that a file landed.
probe=$(ssh "$host" .local/libexec/duo-counter status deadbeefdeadbeefdeadbeefdeadbeef)
[[ "$probe" = 0 ]] || { echo "unexpected answer from $host: '$probe'" >&2; exit 1; }
echo "duo-counter is working on $host"
