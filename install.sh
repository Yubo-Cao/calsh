#!/usr/bin/env bash
# install.sh — set up calsh / duo / duo-headless on a fresh Linux box.
#
# What this does (all reversible — see uninstall.sh equivalents at the bottom):
#   1. Creates ~/.duo-headless/.venv with pycryptodome + requests.
#   2. Symlinks bin/duo, duo-approve, duo-askpass and duo-headless into ~/.local/bin/.
#   3. Optionally symlinks examples/caltech/calsh into ~/.local/bin/ too.
#
# It does NOT enroll the device — see docs/ENROLLMENT.md for that step.
# It does NOT clobber existing ~/.duo-headless/{key.pem,response.json}.

set -euo pipefail

repo_root=$(cd "$(dirname "$0")" && pwd)
bin_src="$repo_root/bin"
caltech_src="$repo_root/examples/caltech"
state_dir="$HOME/.duo-headless"
venv_dir="$state_dir/.venv"
install_dir="$HOME/.local/bin"

with_caltech=0
yes=0
for arg in "$@"; do
    case "$arg" in
        --with-caltech) with_caltech=1 ;;
        -y|--yes)       yes=1 ;;
        -h|--help)
            sed -n '2,12p' "$0" | sed 's/^# \?//'
            exit 0
            ;;
        *) echo "install.sh: unknown arg: $arg" >&2; exit 2 ;;
    esac
done

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*"; }
ask() {
    # ask <prompt> — return 0 on y/Y, 1 otherwise.
    [[ "$yes" = 1 ]] && return 0
    local reply
    read -rp "$1 [y/N] " reply
    [[ "$reply" =~ ^[Yy]$ ]]
}

# --- preflight ---------------------------------------------------------------

if ! command -v python3 >/dev/null; then
    echo "python3 not found on PATH. Install Python 3.11+ first." >&2
    exit 1
fi

py_version=$(python3 -c 'import sys; print(".".join(map(str, sys.version_info[:2])))')
if ! python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)'; then
    echo "Python 3.11+ required, found $py_version" >&2
    exit 1
fi

if ! command -v notify-send >/dev/null; then
    warn "notify-send not found — desktop notifications won't work. Install libnotify if you want them."
fi
if ! command -v zbarimg >/dev/null; then
    warn "zbarimg not found — needed for QR-based enrollment. Install 'zbar' (Arch) or 'zbar-tools' (Debian) before running 'duo enroll --qr'."
fi

mkdir -p "$install_dir"
if ! echo ":$PATH:" | grep -q ":$install_dir:"; then
    warn "$install_dir is not on your PATH. Add it (e.g. add 'export PATH=\"\$HOME/.local/bin:\$PATH\"' to ~/.bashrc) so the commands resolve."
fi

# --- venv --------------------------------------------------------------------

mkdir -p "$state_dir"
chmod 700 "$state_dir"

if [[ -x "$venv_dir/bin/python" ]]; then
    say "venv exists at $venv_dir, skipping creation"
else
    say "creating venv at $venv_dir"
    python3 -m venv "$venv_dir"
fi

say "installing dependencies into venv"
"$venv_dir/bin/pip" install --quiet --upgrade pip
"$venv_dir/bin/pip" install --quiet 'pycryptodome>=3.20' 'requests>=2.31'

# --- symlinks ----------------------------------------------------------------

link() {
    # link <src> <dst>
    local src="$1" dst="$2"
    if [[ -L "$dst" || -e "$dst" ]]; then
        if [[ -L "$dst" && "$(readlink "$dst")" = "$src" ]]; then
            say "symlink already correct: $dst -> $src"
            return
        fi
        warn "$dst exists and isn't our symlink"
        if ! ask "Replace it with a symlink to $src?"; then
            warn "skipping $dst"
            return
        fi
        rm -f "$dst"
    fi
    ln -s "$src" "$dst"
    say "linked $dst -> $src"
}

for name in duo duo-approve duo-askpass duo-headless; do
    link "$bin_src/$name" "$install_dir/$name"
done

if [[ "$with_caltech" = 1 ]] || ask "Symlink examples/caltech/calsh into ~/.local/bin/ as the Caltech HPC SSH wrapper?"; then
    link "$caltech_src/calsh" "$install_dir/calsh"
fi

# --- done --------------------------------------------------------------------

say "done"
cat <<NEXT

Next steps:
  1. (If you haven't enrolled yet) Open your Duo device-management portal,
     screenshot the activation QR, then run:
         duo enroll --qr ~/duo-qr.png
     See docs/ENROLLMENT.md for details.
  2. duo status         # verify enrollment
  3. duo listen         # interactive notifier — leave running, trigger a real
                        # auth elsewhere, see the notification, click Approve.
  4. (Caltech users) calsh   # one-command SSH into the HPC login host.

Uninstall:
  rm -f $install_dir/{duo,duo-approve,duo-askpass,duo-headless,calsh}
  rm -rf $venv_dir
  # Keep ~/.duo-headless/{key.pem,response.json} if you might re-install,
  # otherwise rm them to fully revoke this device locally.
NEXT
