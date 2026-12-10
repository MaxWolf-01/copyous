#!/usr/bin/env -S uv run --script --quiet
# /// script
# requires-python = ">=3.11"
# dependencies = ["tyro", "pillow"]
# ///
"""Check that Copyous stays enabled through a screen lock, and records, shows and runs nothing while it lasts.

Starts the same private headless shell as memtest.py, copies a text, opens the dialog and locks the screen. While
it is locked a text is copied, the dialog is asked to open by D-Bus and by its shortcut, and the history is asked to
clear. Every check is made once unlocked first, so a check that cannot fail is caught as one that never passed. The
history is read from the JSON database the extension writes.

A headless shell has no GDM, so it has no screen shield; the helper extension locks it as the shield does: it
clears the clipboard, takes a lock-screen grab and pushes the unlock-dialog session mode.

Exits 1 when a check fails, naming it.

Examples:

    scripts/locktest/locktest.py
    scripts/locktest/locktest.py --zip /path/to/other-build.zip --keep
"""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

import tyro

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "memtest"))
import memtest

UUID = memtest.COPYOUS_UUID
EXT = f"Main.extensionManager.lookup('{UUID}')"
HELPER = f"Main.extensionManager.lookup('{memtest.HELPER_UUID}')"

KEYFILE = f"""[org/gnome/shell]
enabled-extensions=['{UUID}', '{memtest.HELPER_UUID}']
disable-user-extensions=false
welcome-dialog-last-shown-version='4294967295'

[org/gnome/shell/extensions/copyous]
database-backend='json'
history-time=60
indicator-display='icon-only'
open-clipboard-dialog-shortcut=['<Super><Shift>v']
"""

# Super+Shift+V through a virtual keyboard, as a person presses it
PRESS_SHORTCUT = """(() => {
	const seat = Clutter.get_default_backend().get_default_seat();
	globalThis.locktestKeyboard ??= seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
	const keys = [Clutter.KEY_Super_L, Clutter.KEY_Shift_L, Clutter.KEY_v];
	const now = GLib.get_monotonic_time();
	keys.forEach((k, i) => globalThis.locktestKeyboard.notify_keyval(now + i, k, Clutter.KeyState.PRESSED));
	keys.reverse().forEach((k, i) => globalThis.locktestKeyboard.notify_keyval(now + 10 + i, k, Clutter.KeyState.RELEASED));
	return 1;
})()"""


@dataclass
class Args:
    zip: Path = memtest.REPO / "dist" / f"{UUID}.zip"
    """Extension build to check, as packed by `make build`."""
    keep: bool = False
    """Keep the run directory (shell log, the private home) instead of deleting it."""


class Session:
    def __init__(self, shell: memtest.Shell):
        self.shell = shell
        self.failures: list[str] = []

    def check(self, name: str, ok: bool) -> None:
        print(f"{'ok  ' if ok else 'FAIL'} {name}")
        if not ok:
            self.failures.append(name)

    def eval(self, expression: str):
        return self.shell.eval(expression)

    def copy(self, text: str) -> None:
        self.eval(f"(St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, {json.dumps(text)}), 1)")
        time.sleep(2)  # the JSON database writes a second after its last change

    def history(self) -> list[str]:
        path = self.shell.home / ".local/share" / UUID / "clipboard.json"
        return [e["content"] for e in json.loads(path.read_text())["entries"]] if path.exists() else []

    def enabled(self) -> bool:
        return self.eval(f"{EXT}?.state") == 1  # ExtensionState.ACTIVE

    def opened(self) -> bool:
        return self.eval(f"{EXT}.stateObj.clipboardDialog.opened")

    def indicator_shown(self) -> bool:
        return self.eval(f"Main.panel.statusArea['{UUID}']?.container.visible ?? false")

    def history_timer(self) -> bool:
        return self.eval(f"{EXT}.stateObj.historyTimeoutId >= 0")

    def watched(self) -> bool:
        """Whether the shell holds an inotify watch on a directory Copyous watches"""
        dirs = [self.shell.home / ".config" / UUID, self.shell.home / ".local/share" / UUID]
        inodes = {d.stat().st_ino for d in dirs if d.exists()}
        watches = set()
        for fdinfo in Path(f"/proc/{self.shell.shell.pid}/fdinfo").iterdir():
            try:
                text = fdinfo.read_text()
            except OSError:
                continue
            for line in text.splitlines():
                if line.startswith("inotify "):
                    fields = dict(f.split(":", 1) for f in line.split()[1:])
                    watches.add(int(fields["ino"], 16))
        return bool(inodes & watches)

    def close(self) -> None:
        """Closes the dialog directly, since the shortcut and D-Bus Toggle would close an open one too"""
        self.eval(f"({EXT}.stateObj.clipboardDialog.close(), 1)")
        time.sleep(0.5)


def run(s: Session) -> None:
    s.copy("copied before the lock")
    s.check("a copy while unlocked is recorded", "copied before the lock" in s.history())
    s.check("the indicator shows while unlocked", s.indicator_shown())
    s.check("the history timer runs while unlocked", s.history_timer())
    s.check("Copyous watches its files while unlocked", s.watched())

    s.eval(PRESS_SHORTCUT)
    time.sleep(1)
    s.check("the shortcut opens the dialog while unlocked", s.opened())
    s.close()

    for name, call in [("D-Bus Show", lambda: s.shell.copyous("Show")), ("D-Bus Toggle", lambda: s.shell.copyous("Toggle"))]:
        call()
        time.sleep(1)
        s.check(f"{name} opens the dialog while unlocked", s.opened())
        s.close()

    s.shell.copyous("Show")
    time.sleep(1)

    # A copy whose read is still under way when the lock comes, as when the lock follows a copy at once
    s.eval(f"(St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, 'copied as the screen locks'), {HELPER}.stateObj.Lock(), 1)")
    time.sleep(2)
    s.check("P1 a copy still being read when the screen locks is not recorded", "copied as the screen locks" not in s.history())
    s.check("P5 Copyous stays enabled through the lock", s.enabled())
    s.check("P1 an open dialog closes at the lock", not s.opened())
    s.check("P1 the indicator hides at the lock", not s.indicator_shown())
    s.check("P3 no history timer runs while locked", not s.history_timer())
    s.check("P3 no file monitor runs while locked", not s.watched())

    s.copy("copied while locked")
    s.check("P1 a copy while locked is not recorded", "copied while locked" not in s.history())

    for name, call in [
        ("the shortcut", lambda: s.eval(PRESS_SHORTCUT)),
        ("D-Bus Show", lambda: s.shell.copyous("Show")),
        ("D-Bus Toggle", lambda: s.shell.copyous("Toggle")),
    ]:
        s.close()
        call()
        time.sleep(1)
        s.check(f"P2 {name} opens no dialog while locked", not s.opened())
    s.close()
    s.shell.copyous("ClearHistory", "true")
    time.sleep(2)
    s.check("P2 D-Bus ClearHistory changes no history while locked", "copied before the lock" in s.history())

    s.shell.helper("Unlock")
    time.sleep(2)
    s.check("the indicator shows again at unlock", s.indicator_shown())
    s.check("the history timer runs again at unlock", s.history_timer())
    s.check("Copyous watches its files again at unlock", s.watched())
    s.copy("copied after the unlock")
    s.check("a copy after unlock is recorded", "copied after the unlock" in s.history())

    s.eval(f"(Main.extensionManager.disableExtension('{UUID}'), 1)")
    time.sleep(2)
    s.check("P5 disabling removes the indicator", s.eval(f"Main.panel.statusArea['{UUID}'] == null"))
    s.check("P5 disabling stops the file monitors", not s.watched())


def main(args: Args) -> None:
    if not args.zip.exists():
        sys.exit(f"locktest: no build at {args.zip}; run `make build` first")
    run_dir = Path(tempfile.mkdtemp(prefix="copyous-locktest-", dir="/var/tmp"))
    shell = memtest.Shell(run_dir, args.zip, "cover")
    (shell.home / ".config/glib-2.0/settings/keyfile").write_text(KEYFILE)
    session = Session(shell)
    try:
        shell.start()
        time.sleep(3)
        run(session)
    finally:
        shell.stop()
        if args.keep:
            print(f"run directory: {run_dir}", file=sys.stderr)
        else:
            shutil.rmtree(run_dir, ignore_errors=True)
    if session.failures:
        sys.exit(f"locktest: {len(session.failures)} check(s) failed")


if __name__ == "__main__":
    main(tyro.cli(Args, description=__doc__))
