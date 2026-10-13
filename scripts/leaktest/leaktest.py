#!/usr/bin/env -S uv run --script --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["tyro", "pillow"]
# ///
"""Check that Copyous leaks nothing into gnome-shell: copying and screen locks leave its memory where it was.

Every run starts the same private headless shell as memtest.py (own D-Bus session bus, own home), with the
settings in settings.ini, and repeats one workload:

- text: a text of 5 to 400 words is copied
- code: a snippet of code is copied, which highlight.js inspects
- image: a 2880x1800 screenshot-like PNG is copied
- toggle: Copyous is disabled and enabled again, as at every screen lock and unlock

Copy workloads open and close the dialog once per round, so the items of new entries are built and drawn
(--no-open-dialog leaves it closed).

A run warms up first, so the history reaches its length and every cache its working size, and then records the
shell's memory after every round, after GC_CYCLES forced garbage collections: anon (anonymous memory, resident plus
swapped) and gpu (what it holds through its DRM file descriptors, less what the driver may purge: Mesa keeps freed
buffers for reuse, marked purgeable). Its growth is the trend of those readings over the rounds, the slope of a
least-squares line times the number of rounds, so that one reading that happens high or low does not decide it, and
its standard error says how much the readings' scatter leaves that trend uncertain.

The same workload runs with Copyous disabled: those runs' growth is what the harness reads when there
is nothing to leak, its noise. A workload passes when every run with Copyous grew anon and gpu by no more than the
largest growth of any run without it. Exits 1 when a workload fails.

JSON schema (--json, and every file --out writes):

    {"build": str, "zip_sha256": str, "commit": str, "backend": str, "settings": str,
     "runs": [{"workload": str, "copyous": bool, "repeat": int, "events": int,
      "rounds": [{"round": int, "anon": float, "gpu": float}], "growth": {"anon": float, "gpu": float},
      "growth_error": {"anon": float, "gpu": float}}],
     "verdicts": {workload: {"noise": {"anon": float, "gpu": float}, "worst": {"anon": float, "gpu": float},
                             "detectable_kib_per_event": {"anon": float, "gpu": float}, "pass": bool}}}

Examples:

    scripts/leaktest/leaktest.py
    scripts/leaktest/leaktest.py --workloads text toggle --repeats 3
    scripts/leaktest/leaktest.py --zip /path/to/other-build.zip --backend json --out results.json
"""

from __future__ import annotations

import base64
import hashlib
import json
import random
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

import tyro

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "memtest"))
import memtest

REPO = memtest.REPO
UUID = memtest.COPYOUS_UUID
SETTINGS = Path(__file__).with_name("settings.ini")

Workload = Literal["text", "code", "image", "toggle"]

KEYFILE = """[org/gnome/shell]
enabled-extensions={extensions}
disable-user-extensions=false
welcome-dialog-last-shown-version='4294967295'

{settings}
[org/gnome/shell/extensions/copyous]
history-length={history_length}
database-backend='{backend}'
"""


@dataclass
class Args:
    zip: Path = REPO / "dist" / f"{UUID}.zip"
    """Extension build to check, as packed by `make build`."""
    workloads: tuple[Workload, ...] = ("text", "code", "image", "toggle")
    repeats: int = 2
    """Runs per workload, with Copyous and without."""
    backend: Literal["sqlite", "json", "memory"] = "sqlite"
    history_length: int = 30
    """Short, so the warm-up fills the history and the rounds after it measure no growth that history explains."""
    prefill: int = 100
    """Texts copied before a toggle run, so every enable loads a history."""
    warmup: int = 5
    """Rounds before the first reading."""
    rounds: int = 8
    """Rounds read after the warm-up."""
    open_dialog: bool = True
    """Open and close the dialog after every round of copies."""
    events: dict[str, int] = field(default_factory=lambda: {"text": 25, "code": 25, "image": 6, "toggle": 4})
    """Events per round, by workload."""
    hljs: Path | None = Path.home() / ".local/share" / UUID / "highlight.min.js"
    """highlight.js build to install, so code is highlighted as in a real session."""
    out: Path | None = None
    """Also write the JSON here."""
    keep: bool = False
    """Keep each run's directory (shell log, private home) instead of deleting it."""
    json: bool = False
    """Emit JSON to stdout instead of the tables."""


WORDS = "the of and to in is was for on that with as by it at from this be or are an which have not had".split()


def prose(rng: random.Random, words: int) -> str:
    return " ".join(rng.choice(WORDS) for _ in range(words)) + f" {rng.random()}"


def code(rng: random.Random) -> str:
    body = [f"    y{i} = x * {rng.random()} + {i}  # {prose(rng, 5)}" for i in range(rng.randrange(5, 80))]
    return "\n".join([f"def f{rng.randrange(10**9)}(x):", *body, "    return y0"])


# SpiderMonkey keeps the chunks a collection emptied for a few more collections before it returns them; after fewer,
# the JS heap alone reads up to 10 MiB apart from one round to the next
GC_CYCLES = 8
GC_PAUSE = 0.6


def kib(fields: dict[str, str], prefix: str) -> int:
    return sum(int(v.split()[0]) for k, v in fields.items() if k.startswith(prefix))


def gpu_held(pid: int) -> float:
    """MiB the process holds through its DRM file descriptors, less the purgeable part, once per DRM client"""
    clients: dict[str, int] = {}
    for fdinfo in Path(f"/proc/{pid}/fdinfo").iterdir():
        try:
            fields = dict(line.split(":", 1) for line in fdinfo.read_text().splitlines() if ":" in line)
        except OSError:
            continue
        if "drm-client-id" not in fields:
            continue
        clients[fields["drm-client-id"].strip()] = kib(fields, "drm-total-") - kib(fields, "drm-purgeable-")
    return round(sum(clients.values()) / 1024, 1)


class Run:
    def __init__(self, args: Args, workload: Workload, copyous: bool, run_dir: Path):
        self.args, self.workload, self.copyous, self.run_dir = args, workload, copyous, run_dir
        self.rng = random.Random(1)
        self.shell = memtest.Shell(run_dir, args.zip, "cover")
        extensions = [UUID, memtest.HELPER_UUID] if copyous else [memtest.HELPER_UUID]
        (self.shell.home / ".config/glib-2.0/settings/keyfile").write_text(
            KEYFILE.format(
                extensions=repr(extensions),
                settings=SETTINGS.read_text(),
                history_length=args.history_length,
                backend=args.backend,
            )
        )
        if args.hljs and args.hljs.exists():
            data = self.shell.home / ".local/share" / UUID
            data.mkdir(parents=True, exist_ok=True)
            shutil.copy2(args.hljs, data / "highlight.min.js")
        self.images = run_dir / "images"
        self.images.mkdir()
        self.count = 0

    def copy_text(self, text: str) -> None:
        b64 = base64.b64encode(text.encode()).decode()
        self.shell.eval(
            "(St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD,"
            f" new TextDecoder().decode(GLib.base64_decode('{b64}'))), 1)"
        )
        time.sleep(0.15)

    def event(self) -> None:
        self.count += 1
        if self.workload == "text":
            self.copy_text(prose(self.rng, self.rng.randrange(5, 400)))
        elif self.workload == "code":
            self.copy_text(code(self.rng))
        elif self.workload == "image":
            path = self.images / f"{self.count}.png"
            memtest.make_screenshot(path, (2880, 1800), seed=self.count)
            self.shell.helper("CopyImage", str(path))
            time.sleep(0.6)
            path.unlink()
        elif self.workload == "toggle":
            if self.copyous:
                self.shell.eval(f"(Main.extensionManager.disableExtension('{UUID}'), 1)")
                time.sleep(0.5)
                self.shell.eval(f"(Main.extensionManager.enableExtension('{UUID}'), 1)")
            else:
                time.sleep(0.5)
            time.sleep(2.5)
        else:
            raise ValueError(f"unknown workload {self.workload}")

    def end_round(self) -> None:
        if self.copyous and self.workload != "toggle" and self.args.open_dialog:
            self.shell.copyous("Show")
            time.sleep(1.5)
            self.shell.copyous("Hide")
            time.sleep(0.5)

    def reading(self) -> dict:
        for _ in range(GC_CYCLES):
            self.shell.eval("(System.gc(), 1)")
            time.sleep(GC_PAUSE)
        pid = self.shell.shell.pid
        # A DRM client's fdinfo can read wrong for a moment, once even below zero
        gpu = []
        for _ in range(3):
            gpu.append(gpu_held(pid))
            time.sleep(0.2)
        return {"anon": memtest.memory(pid)["anon"], "gpu": statistics.median(gpu)}

    def measure(self) -> list[dict]:
        events = self.args.events[self.workload]
        self.shell.start()
        time.sleep(3)
        if self.workload == "toggle":
            for _ in range(self.args.prefill):
                self.copy_text(prose(self.rng, self.rng.randrange(5, 400)))
        rounds = []
        for r in range(-self.args.warmup, self.args.rounds + 1):
            if r > -self.args.warmup:
                for _ in range(events):
                    self.event()
                self.end_round()
            if r >= 0:
                rounds.append({"round": r, **self.reading()})
                if not self.args.json:
                    print(f"  {self.workload} copyous={self.copyous} round {r}: {rounds[-1]}", file=sys.stderr)
        return rounds


def trend(readings: list[float]) -> tuple[float, float]:
    """Growth from the first reading to the last along the least-squares line through them all, and its standard
    error: how far the readings scatter about that line allows it to be off"""
    n = len(readings)
    mean_x, mean_y = (n - 1) / 2, statistics.fmean(readings)
    sxx = sum((x - mean_x) ** 2 for x in range(n))
    slope = sum((x - mean_x) * (y - mean_y) for x, y in enumerate(readings)) / sxx
    residuals = [y - (mean_y + slope * (x - mean_x)) for x, y in enumerate(readings)]
    error = (sum(r**2 for r in residuals) / (n - 2) / sxx) ** 0.5 if n > 2 else 0.0
    return slope * (n - 1), error * (n - 1)


def run_one(args: Args, workload: Workload, copyous: bool, repeat: int) -> dict:
    run_dir = Path(tempfile.mkdtemp(prefix="copyous-leaktest-", dir="/var/tmp"))
    run = Run(args, workload, copyous, run_dir)
    try:
        rounds = run.measure()
    finally:
        run.shell.stop()
        if args.keep:
            print(f"leaktest: run directory kept at {run_dir}", file=sys.stderr)
        else:
            shutil.rmtree(run_dir, ignore_errors=True)
    trends = {k: trend([r[k] for r in rounds]) for k in ("anon", "gpu")}
    growth = {k: round(t, 1) for k, (t, _) in trends.items()}
    return {
        "workload": workload,
        "copyous": copyous,
        "repeat": repeat,
        "events": args.events[workload] * args.rounds,
        "rounds": rounds,
        "growth": growth,
        "growth_error": {k: round(e, 1) for k, (_, e) in trends.items()},
    }


def verdicts(runs: list[dict]) -> dict:
    result = {}
    for workload in dict.fromkeys(r["workload"] for r in runs):
        off = [r["growth"] for r in runs if r["workload"] == workload and not r["copyous"]]
        on = [r["growth"] for r in runs if r["workload"] == workload and r["copyous"]]
        if not off or not on:
            continue
        noise = {k: max(abs(g[k]) for g in off) for k in ("anon", "gpu")}
        worst = {k: max(g[k] for g in on) for k in ("anon", "gpu")}
        events = min(r["events"] for r in runs if r["workload"] == workload)
        result[workload] = {
            "noise": noise,
            "worst": worst,
            # The smallest leak per event a run would show above the noise
            "detectable_kib_per_event": {k: round(max(noise[k], 0.1) * 1024 / events, 1) for k in noise},
            "pass": all(worst[k] <= noise[k] for k in noise),
        }
    return result


def build_name(zip_path: Path) -> str:
    metadata = subprocess.run(["unzip", "-p", str(zip_path), "metadata.json"], capture_output=True, text=True)
    return json.loads(metadata.stdout).get("version-name", "?") if metadata.returncode == 0 else "?"


def main(args: Args) -> None:
    if not args.zip.exists():
        sys.exit(f"leaktest: no build at {args.zip}; run `make build` first")
    runs = []
    for workload in args.workloads:
        for repeat in range(args.repeats):
            for copyous in (False, True):
                runs.append(run_one(args, workload, copyous, repeat))
    result = {
        "build": build_name(args.zip),
        "zip_sha256": hashlib.sha256(args.zip.read_bytes()).hexdigest(),
        # The checkout the harness ran from, which built the zip only if it is dist/'s
        "commit": subprocess.run(
            ["git", "-C", str(REPO), "describe", "--always", "--dirty"], capture_output=True, text=True
        ).stdout.strip(),
        "backend": args.backend,
        "settings": SETTINGS.read_text(),
        "runs": runs,
        "verdicts": verdicts(runs),
    }
    if args.out:
        args.out.write_text(json.dumps(result, indent=1) + "\n")
    if args.json:
        print(json.dumps(result, indent=1))
    else:
        print(f"build {result['build']}, {args.backend} backend; growth over {args.rounds} rounds after warm-up, MiB\n")
        print(f"{'workload':<8} {'copyous':<8} {'anon':>24} {'gpu':>24}")
        for workload in args.workloads:
            for copyous in (False, True):
                both = [r for r in runs if r["workload"] == workload and r["copyous"] == copyous]
                cells = [
                    " ".join(f"{r['growth'][k]:+.1f}±{r['growth_error'][k]:.1f}" for r in both) for k in ("anon", "gpu")
                ]
                print(f"{workload:<8} {'on' if copyous else 'off':<8} {cells[0]:>24} {cells[1]:>24}")
        print()
        for workload, v in result["verdicts"].items():
            verdict = "ok" if v["pass"] else "LEAK"
            detectable = v["detectable_kib_per_event"]
            print(
                f"{workload:<8} worst {v['worst']['anon']:+.1f} anon {v['worst']['gpu']:+.1f} gpu"
                f" against noise {v['noise']['anon']:.1f} anon {v['noise']['gpu']:.1f} gpu  [{verdict}];"
                f" a leak shows from {detectable['anon']} KiB anon or {detectable['gpu']} KiB gpu per event"
            )
    sys.exit(0 if all(v["pass"] for v in result["verdicts"].values()) else 1)


if __name__ == "__main__":
    main(tyro.cli(Args, description=__doc__))
