"""End-to-end tests: the real scripts against a local fake Duo server."""
import concurrent.futures
import importlib.machinery
import importlib.util
import os
import pathlib
import shutil
import subprocess
import sys

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from fake_duo import FakeDuo  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent
BIN = ROOT / "bin"


def load(name):
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_"), str(BIN / name))
    module = importlib.util.module_from_spec(
        importlib.util.spec_from_loader(loader.name, loader))
    sys.dont_write_bytecode = True
    loader.exec_module(module)
    return module


askpass = load("duo-askpass")


@pytest.fixture(scope="session")
def server(tmp_path_factory):
    return FakeDuo(tmp_path_factory.mktemp("duo"))


class Sandbox:
    """A throwaway $HOME with the tools linked where install.sh puts them."""

    def __init__(self, home, server):
        self.home, self.server = home, server
        self.state = home / ".duo-headless"
        local = home / ".local/bin"
        local.mkdir(parents=True)
        for name in ("duo", "duo-approve", "duo-askpass", "duo-headless"):
            (local / name).symlink_to(BIN / name)
        (self.state / ".venv/bin").mkdir(parents=True)
        python = self.state / ".venv/bin/python"
        python.write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n')
        python.chmod(0o755)
        fake = home / "fake"
        fake.mkdir()
        shutil.copy(ROOT / "tests/fake_ssh", fake / "ssh")
        self.env = {
            "HOME": str(home), "PATH": f"{fake}:{local}:/usr/bin:/bin",
            "REQUESTS_CA_BUNDLE": str(server.cert), "FAKE_DUO": server.host,
            "FAKE_SSH_LOG": str(home / "ssh.log"),
        }

    def run(self, *args, **env):
        return subprocess.run([str(a) for a in args], env={**self.env, **env}, text=True,
                              capture_output=True, stdin=subprocess.DEVNULL, timeout=60)

    def enroll(self):
        result = self.run("duo", "enroll", f"https://{self.server.host}/activate/CODE")
        assert result.returncode == 0, result.stderr
        return result


@pytest.fixture
def box(tmp_path, server):
    server.reset()
    server.reject_activation = False
    return Sandbox(tmp_path, server)


# --- device profile and enrollment -------------------------------------------

def test_enrolls_with_a_coherent_ios_profile(box):
    box.enroll()
    profile = box.server.profile
    assert (profile["platform"], profile["manufacturer"]) == ("iOS", "Apple")
    assert profile["app_id"] == "com.duosecurity.DuoMobile"
    assert profile["pkpush"] == "rsa-sha512"
    box.run("duo", "approve")  # a signed request, after activation
    assert box.server.polls == 1
    assert box.server.user_agents == {
        f"DuoMobileApp/{profile['app_version']} (arm64; iOS {profile['version']}); "
        "Client: Foundation"}
    for name in ("key.pem", "response.json"):
        assert (box.state / name).stat().st_mode & 0o777 == 0o600


def test_rejected_activation_leaves_nothing_behind(box):
    box.server.reject_activation = True
    result = box.run("duo", "enroll", f"https://{box.server.host}/activate/CODE")
    assert result.returncode != 0
    assert "HTTP 403" in result.stderr and "CODE" not in result.stderr
    assert not (box.state / "key.pem").exists()
    box.server.reject_activation = False
    box.enroll()


def test_refuses_a_key_other_users_can_read(box):
    box.enroll()
    (box.state / "key.pem").chmod(0o644)
    result = box.run("duo", "status")
    assert result.returncode != 0 and "chmod 600" in result.stderr


def test_state_directory_can_be_moved(box, tmp_path):
    other = str(tmp_path / "work")
    result = box.run("duo", "enroll", f"https://{box.server.host}/activate/CODE",
                     DUO_HEADLESS_STATE=other)
    assert result.returncode == 0
    assert not (box.state / "key.pem").exists()
    box.server.push()
    assert "APPROVE" in box.run("duo-approve", "5", "0.1", DUO_HEADLESS_STATE=other).stdout


# --- pushes ------------------------------------------------------------------

def test_one_watch_approves_one_push(box):
    box.enroll()
    first, second = box.server.push(), box.server.push()
    assert box.run("duo-approve", "5", "0.1").returncode == 0
    assert [a["urgid"] for a in box.server.answers] == [first]
    assert [p["urgid"] for p in box.server.pending] == [second]


def test_an_unexpected_push_stays_pending(box):
    box.enroll()
    other = box.server.push("Payroll", "payroll.example.edu")
    ours = box.server.push()
    result = box.run("duo-approve", "5", "0.1", "--expect-host", "login.example.edu")
    assert [a["urgid"] for a in box.server.answers] == [ours]
    assert f"IGNORED {other}" in result.stderr


def test_number_match_code_is_sent_back(box):
    box.enroll()
    box.server.push(step_up_code_info={"correct_answer": "447"})
    box.run("duo", "approve")
    assert box.server.answers[0]["code"] == "447"


def test_http_errors_do_not_print_the_account_key(box):
    box.enroll()
    box.server.public_key = None  # every signature now fails
    result = box.run("duo", "approve")
    assert result.returncode != 0
    assert "HTTP 401" in result.stderr and "akey" not in result.stderr


# --- passcodes ---------------------------------------------------------------

def test_passcodes_follow_rfc_4226(box):
    box.enroll()
    assert box.run("duo", "passcode", "--peek").stdout == "287082\n"
    assert [box.run("duo", "passcode").stdout.strip() for _ in range(3)] == [
        "287082", "359152", "969429"]
    assert box.run("duo", "passcode", "--resync", "8").stdout == "520489\n"


def test_concurrent_passcodes_are_never_repeated(box):
    box.enroll()
    with concurrent.futures.ThreadPoolExecutor(12) as pool:
        codes = list(pool.map(lambda _: box.run("duo", "passcode").stdout, range(12)))
    assert len(set(codes)) == 12
    assert (box.state / "hotp_counter").read_text() == "12\n"


def test_a_damaged_counter_is_not_restarted(box):
    box.enroll()
    counter = box.state / "hotp_counter"
    counter.write_text("garbage")
    counter.chmod(0o600)
    result = box.run("duo", "passcode")
    assert result.returncode != 0 and result.stdout == ""
    assert counter.read_text() == "garbage"
    assert box.run("duo", "passcode", "--resync", "0").stdout == "287082\n"


# --- the Duo menu ------------------------------------------------------------

MENU = (" 1. Duo Push to XXX-XXX-1234\n 2. Phone call to XXX-XXX-1234\n"
        " 3. SMS passcodes to XXX-XXX-1234 (next code starts with: 2)\n"
        " 4. Duo Push to iOS\n\nPasscode or option (1-4): ")


def test_picks_the_push_entry_without_a_phone_number():
    assert askpass.select_option(MENU) == ("4", True)


@pytest.mark.parametrize("number", ["+1 XXX-XXX-1234", "(XXX) XXX-1234", "***-1234", "5551234"])
def test_never_picks_a_phone(number):
    assert askpass.select_option(f" 1. Duo Push to {number}\n") == (None, False)


def test_a_forced_phone_entry_is_left_to_the_phone():
    assert askpass.select_option(MENU, "1") == ("1", False)
    assert askpass.select_option(MENU, "4") == ("4", True)


@pytest.mark.parametrize("prompt", [
    "Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
    "Enter passphrase for key '/home/you/.ssh/id_ed25519': ",
    "Passcode or option (1-3): "])
def test_answers_nothing_when_unsure(box, prompt):
    result = box.run("duo-askpass", prompt)
    assert (result.returncode, result.stdout) == (1, "")


# --- the SSH wrappers --------------------------------------------------------

@pytest.mark.parametrize("wrapper", [["calsh"], ["ssh-alert.sh", "caltech"]])
def test_ssh_wrappers_log_in_without_a_phone(box, wrapper):
    box.enroll()
    result = box.run(ROOT / "examples/caltech" / wrapper[0], *wrapper[1:], "hostname",
                     SSH_ALERT_NOTIFY="0")
    assert result.returncode == 0, result.stderr
    assert "logged in" in result.stdout
    assert (box.home / "ssh.log").read_text() == "3\n"
    assert [a["answer"] for a in box.server.answers] == ["approve"]


def test_calsh_can_leave_the_push_to_the_user(box):
    box.enroll()
    box.run(ROOT / "examples/caltech/calsh", SSH_DUO_APPROVE="0")
    assert box.server.polls == 0 and box.server.answers == []


def test_concurrent_calsh_triggers_one_duo_push(box):
    """Concurrent cold calsh invocations serialize on flock and authenticate once."""
    box.enroll()
    cm_path = box.home / ".ssh/cm/user@login.example.edu:22"
    marker = box.home / "master.alive"
    wrapper = box.home / "fake/ssh"
    wrapper.write_text(f"""#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" = "-G" ]]; then
    printf 'controlpath %s\\ncontrolpersist 86400\\n' "{cm_path}"
    exit 0
fi
if [[ "$1" = "-O" && "$2" = "check" ]]; then
    [[ -f "{marker}" ]] && exit 0 || exit 255
fi
if [[ "$1" = "-fN" ]]; then
    sleep 0.2
    "{ROOT / 'tests/fake_ssh'}" "$@" >/dev/null
    touch "{marker}"
    exit 0
fi
if [[ -f "{marker}" ]]; then
    printf 'multiplexed %s\\n' "${{@: -1}}"
    exit 0
fi
exit 255
""")
    wrapper.chmod(0o755)
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        results = list(pool.map(
            lambda i: box.run(ROOT / "examples/caltech/calsh", f"cmd-{i}"),
            range(4),
        ))
    assert all(r.returncode == 0 for r in results), [r.stderr for r in results]
    assert sorted(r.stdout.strip() for r in results) == [f"multiplexed cmd-{i}" for i in range(4)]
    assert len(box.server.answers) == 1
    assert (box.home / "ssh.log").read_text().splitlines() == ["3"]

