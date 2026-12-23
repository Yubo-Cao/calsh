"""The shared counter: each number is handed out once."""
import concurrent.futures
import os
import shutil
import subprocess
import sys
import time

import pytest
from test_duo import ROOT, box, server  # noqa: F401

HERE = ROOT / "examples/shared-counter"
ID = "a" * 32


@pytest.fixture
def counter(tmp_path):
    def run(*args, check=True):
        return subprocess.run(
            [sys.executable, HERE / "duo-counter", *map(str, args)], text=True,
            capture_output=True, check=check,
            env={"PATH": os.environ["PATH"], "DUO_COUNTER_DIR": str(tmp_path / "counters")})
    run.directory = tmp_path / "counters"
    return run


def value(result):
    return int(result.stdout)


def test_numbers_only_go_up(counter):
    assert value(counter("status", ID)) == 0
    assert value(counter("reserve", ID, 0)) == 1
    assert value(counter("reserve", ID, 10)) == 11  # a client that knows better
    assert value(counter("reserve", ID, 0)) == 12   # a client that is behind
    assert value(counter("peek", ID, 0)) == 13
    assert value(counter("sync", ID, 5)) == 12
    assert value(counter("sync", ID, 20)) == 20
    assert value(counter("status", ID)) == 20
    assert value(counter("reserve", "b" * 32, 0)) == 1


def test_concurrent_clients_never_share_a_number(counter):
    with concurrent.futures.ThreadPoolExecutor(16) as pool:
        got = list(pool.map(lambda _: value(counter("reserve", ID, 0)), range(40)))
    assert sorted(got) == list(range(1, 41))


@pytest.mark.parametrize("content", ["", "garbage", "-3", "1" * 40])
def test_a_damaged_counter_is_an_error(counter, content):
    counter("reserve", ID, 0)
    (counter.directory / f"{ID}.counter").write_text(content)
    result = counter("reserve", ID, 0, check=False)
    assert result.returncode != 0 and result.stdout == ""


def test_state_is_private_and_links_are_refused(counter, tmp_path):
    counter("reserve", ID, 0)
    path = counter.directory / f"{ID}.counter"
    assert counter.directory.stat().st_mode & 0o777 == 0o700
    assert path.stat().st_mode & 0o777 == 0o600
    path.unlink()
    path.symlink_to(tmp_path / "elsewhere")
    (tmp_path / "elsewhere").write_text("1")
    assert counter("reserve", ID, 0, check=False).returncode != 0


@pytest.mark.parametrize("args", [
    ("reserve", "../../etc/passwd", 0), ("reserve", ID), ("reserve", ID, -1),
    ("status", ID, 1), ("decrement", ID, 1)])
def test_bad_requests_are_refused(counter, args):
    result = counter(*args, check=False)
    assert result.returncode != 0 and result.stdout == ""


# --- the example client ------------------------------------------------------

def client(box, tmp_path, *args, seed="", **env):  # noqa: F811
    server_program = tmp_path / "counter-server"
    server_program.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{HERE}/duo-counter" "$@"\n')
    server_program.chmod(0o755)
    return subprocess.run([HERE / "client-example.sh", *args], input=seed, text=True,
                          capture_output=True, timeout=60, env={
                              **box.env, "PATH": f"{box.env['PATH']}:{os.environ['PATH']}",
                              "DUO_COUNTER": str(server_program),
                              "DUO_COUNTER_DIR": str(tmp_path / "shared"), **env})


def test_two_machines_with_one_enrollment_get_different_passcodes(box, tmp_path):  # noqa: F811
    box.enroll()
    other = tmp_path / "other"
    other.mkdir(mode=0o700)
    for name in ("key.pem", "response.json"):
        shutil.copy2(box.state / name, other / name)
    box.run("duo", "passcode")  # this machine already used counter 1
    assert client(box, tmp_path, "sync").stdout == "1\n"
    codes = [client(box, tmp_path, "hotp", **env).stdout.strip() for env in (
        {"DUO_HEADLESS_STATE": str(other)}, {}, {"DUO_HEADLESS_STATE": str(other)})]
    assert codes == ["359152", "969429", "338314"]  # RFC 4226, counters 2-4


def test_no_passcode_without_the_server(box, tmp_path):  # noqa: F811
    box.enroll()
    result = client(box, tmp_path, "hotp", DUO_COUNTER="false")
    assert result.returncode != 0 and result.stdout == ""
    assert not (box.state / "hotp_counter").exists()


@pytest.mark.skipif(not shutil.which("oathtool"), reason="needs oathtool")
def test_totp_codes_are_for_the_reserved_step(box, tmp_path):  # noqa: F811
    seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    while time.time() % 30 > 20:
        time.sleep(1)
    step = int(time.time()) // 30

    def code(at):
        return subprocess.run(["oathtool", "--totp", "-b", "--now", f"@{at * 30}", seed],
                              capture_output=True, text=True, check=True).stdout

    offline = client(box, tmp_path, "totp", "x", seed=seed, DUO_COUNTER="false")
    assert offline.stdout == code(step) and "unavailable" in offline.stderr
    assert client(box, tmp_path, "totp", "x", seed=seed).stdout == code(step)
    assert client(box, tmp_path, "totp", "x", seed=seed).stdout == code(step + 1)
    assert time.time() // 30 == step + 1  # it waited
