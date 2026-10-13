#!/usr/bin/env -S uv run --script --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["tyro", "pillow"]
# ///
"""Find what leaks: repeat one JavaScript expression inside the same private shell as leaktest.py, Copyous enabled,
and read the shell's memory after every round, as leaktest.py reads it.

Each probe is name=expression. The expression is evaluated --per times a round, with --pause seconds after each; it
sees the shell's Main, St, Clutter, Gio, GLib and System. Copyous's own modules are reached through a dynamic import
of their file under the extension's directory, and its extension object as stateObj. Each probe runs in a shell of its
own and prints the readings and the growth per evaluation.

Examples, which bisected what every disable and enable leaked:

    E="Main.extensionManager.lookup('copyous@boerdereinar.dev')"
    scripts/leaktest/probe.py \\
        "toggle=(Main.extensionManager.disableExtension($E.uuid), Main.extensionManager.enableExtension($E.uuid))" \\
        "dialog=import($E.dir.get_child('lib/ui/clipboardDialog.js').get_uri()).then((m) =>
            new m.ClipboardDialog($E.stateObj).destroy())"
"""

from __future__ import annotations

import shutil
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import tyro

sys.path.insert(0, str(Path(__file__).resolve().parent))
import leaktest


@dataclass
class Args:
    probes: tyro.conf.Positional[list[str]]
    """name=expression"""
    zip: Path = leaktest.REPO / "dist" / f"{leaktest.UUID}.zip"
    """Extension build to probe, as packed by `make build`."""
    rounds: int = 6
    """Rounds read after the warm-up."""
    warmup: int = 2
    """Rounds before the first reading."""
    per: int = 10
    """Evaluations per round."""
    pause: float = 0.5
    """Seconds after each evaluation, so what it started can finish."""
    backend: Literal["sqlite", "json", "memory"] = "sqlite"
    prefill: int = 0
    """Texts copied before the warm-up, so Copyous has a history."""


def probe(args: Args, name: str, expression: str) -> None:
    run_dir = Path(tempfile.mkdtemp(prefix="copyous-probe-", dir="/var/tmp"))
    run = leaktest.Run(leaktest.Args(zip=args.zip, backend=args.backend), "toggle", True, run_dir)
    try:
        run.shell.start()
        time.sleep(3)
        for _ in range(args.prefill):
            run.copy_text(leaktest.prose(run.rng, run.rng.randrange(5, 400)))
        readings = []
        for r in range(-args.warmup, args.rounds + 1):
            if r > -args.warmup:
                for _ in range(args.per):
                    run.shell.eval(f"({expression}, 1)")
                    time.sleep(args.pause)
            if r >= 0:
                readings.append(run.reading())
    finally:
        run.shell.stop()
        shutil.rmtree(run_dir, ignore_errors=True)

    evaluations = args.rounds * args.per
    for k in ("anon", "gpu"):
        growth, error = leaktest.trend([x[k] for x in readings])
        print(
            f"{name} {k}: {[x[k] for x in readings]} MiB, {growth:+.1f}±{error:.1f} MiB,"
            f" {growth * 1024 / evaluations:+.1f} KiB per evaluation",
            flush=True,
        )


def main(args: Args) -> None:
    if not args.zip.exists():
        sys.exit(f"probe: no build at {args.zip}; run `make build` first")
    for named in args.probes:
        name, _, expression = named.partition("=")
        probe(args, name, expression)


if __name__ == "__main__":
    main(tyro.cli(Args, description=__doc__))
