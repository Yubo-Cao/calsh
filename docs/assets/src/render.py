# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright", "pycryptodome", "requests"]
# ///
"""Rebuild cover.png and demo.gif:  uv run docs/assets/src/render.py

demo.gif is the output of the real scripts, with real timings, run in a
throwaway $HOME against tests/fake_duo.py. Only the ssh login behind calsh is
simulated (tests/fake_ssh). Needs ffmpeg, the Geist fonts, and a Playwright
Chromium (or CHROMIUM=/path/to/chrome).
"""
import html
import os
import pathlib
import subprocess
import sys
import tempfile
import time

from playwright.sync_api import sync_playwright

SRC = pathlib.Path(__file__).resolve().parent
ROOT = SRC.parents[2]
sys.path.insert(0, str(ROOT / "tests"))
from fake_duo import FakeDuo  # noqa: E402

SQUEUE = ("  JOBID PARTITION     NAME  ST        TIME  NODES\\n"
          " 481516       gpu    train   R     3:14:15      1\\n"
          " 481623 expansion    sweep  PD        0:00      4\\n")
STEPS = [
    ("# this laptop is enrolled as a Duo device", None),
    ("duo status", "duo status"),
    ("# cold login: calsh answers the menu and approves its own push", None),
    ("calsh 'squeue -u $USER'", "calsh 'squeue -u $USER'"),
    ("# or just get a code to type", None),
    ("duo passcode 2>/dev/null", "duo passcode 2>/dev/null"),
]
FPS = 12


def record():
    """Run each step for real; return [(typed, output, seconds)]."""
    with tempfile.TemporaryDirectory() as tmp:
        home = pathlib.Path(tmp)
        server = FakeDuo(home)
        local = home / ".local/bin"
        venv = home / ".duo-headless/.venv/bin"
        local.mkdir(parents=True)
        venv.mkdir(parents=True)
        for tool in (*ROOT.glob("bin/*"), ROOT / "examples/caltech/calsh"):
            (local / tool.name).symlink_to(tool)
        (local / "ssh").symlink_to(ROOT / "tests/fake_ssh")
        (venv / "python").write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n')
        (venv / "python").chmod(0o755)
        env = {"HOME": tmp, "PATH": f"{local}:/usr/bin:/bin", "USER": "you",
               "REQUESTS_CA_BUNDLE": str(server.cert), "FAKE_DUO": server.host,
               "FAKE_SSH_OUTPUT": SQUEUE}
        subprocess.run(["duo", "enroll", f"https://{server.host}/activate/DEMO"],
                       env=env, check=True, capture_output=True)
        result = []
        for typed, command in STEPS:
            start, output = time.monotonic(), ""
            if command:
                output = subprocess.run(["bash", "-c", command], env=env, check=True,
                                        capture_output=True, text=True).stdout
            result.append((typed, output, time.monotonic() - start))
        return result


def frames(steps):
    """Yield (html, frame count)."""
    prompt, cursor, done = '<span class="p">$</span> ', '<span class="k"></span>', ""
    for typed, output, seconds in steps:
        style = "c" if typed.startswith("#") else "i"
        for n in range(0, len(typed) + 1, 2 if style == "i" else 3):
            yield f'{done}{prompt}<span class="{style}">{html.escape(typed[:n])}</span>{cursor}', 1
        line = f'{done}{prompt}<span class="{style}">{html.escape(typed)}</span>\n'
        if output:
            yield line + cursor, max(1, round(seconds * FPS))
        done = line + html.escape(output) + ("\n" if output else "")
        yield done + prompt + cursor, 14 if output else 3
    yield done + prompt + cursor, 30


def main():
    with sync_playwright() as p, tempfile.TemporaryDirectory() as tmp:
        browser = p.chromium.launch(executable_path=os.environ.get("CHROMIUM"))
        page = browser.new_page(viewport={"width": 1280, "height": 640})
        page.goto((SRC / "cover.html").as_uri())
        page.evaluate("document.fonts.ready")
        page.screenshot(path=SRC.parent / "cover.png")

        page.set_viewport_size({"width": 960, "height": 620})
        page.goto((SRC / "demo.html").as_uri())
        index = 0
        for text, count in frames(record()):
            page.evaluate("t => document.getElementById('t').innerHTML = t", text)
            shot = page.screenshot()
            for _ in range(count):
                pathlib.Path(tmp, f"{index:05}.png").write_bytes(shot)
                index += 1
        browser.close()
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS),
             "-i", f"{tmp}/%05d.png", "-filter_complex",
             "split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=none",
             str(SRC.parent / "demo.gif")], check=True)
        print(f"{index / FPS:.1f} s")


if __name__ == "__main__":
    main()
