#!/usr/bin/env python3
"""Pair a fresh debug app to a real local Gateway and capture the Chat actions menu.

The TypeScript harness owns the Gateway, session, setup code and adb reverse.
This driver mirrors the release phone test onboarding flow, opens the proof
session, captures the chat screen and the opened Chat actions menu, and asserts
the expected worktree menu label is present while the other revision's label is
absent. Screenshots stay headless-emulator evidence with synthetic fixture data.
"""
import json
import pathlib
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

adb, serial, setup_code, phase, expected_label, other_label, destination, session_title = sys.argv[1:]
output = pathlib.Path(destination)
output.mkdir(parents=True, exist_ok=True)
package = "ai.openclaw.app.debug"


def run(*args):
    return subprocess.check_output([adb, "-s", serial, *args])


def tree():
    raw = run("exec-out", "uiautomator", "dump", "/dev/tty").decode("utf-8", "replace")
    start = raw.find("<?xml")
    end = raw.rfind(">")
    if start < 0 or end < start:
        return None, raw
    return ET.fromstring(raw[start:end + 1]), raw


def find(root, label):
    return next((node for node in root.iter("node")
                 if label in (node.get("text"), node.get("content-desc"))), None)


def wait_for(label, timeout=45):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        root, raw = tree()
        if root is not None and find(root, label) is not None:
            return root, raw
        time.sleep(0.5)
    (output / "last-ui-dump.txt").write_text(raw)
    raise RuntimeError(f"Android UI did not reach {label}")


def tap(label):
    root, _ = wait_for(label)
    node = find(root, label)
    left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
    run("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))


def capture(name, required=(), absent=()):
    for label in required:
        root, _ = wait_for(label)
        if any(find(root, text) is not None for text in absent):
            raise RuntimeError(f"unexpected UI text visible for {name}: {absent}")
    _, raw = tree()
    (output / f"{name}.xml").write_text(raw)
    (output / f"{name}.png").write_bytes(run("exec-out", "screencap", "-p"))


# Onboarding/pairing mirrors AndroidReleasePhoneTest.onboard against the real
# local Gateway provisioned by the harness (no screenshot-mode fixture extras).
run("shell", "am", "force-stop", package)
run("shell", "am", "start", "-W", "-n", f"{package}/ai.openclaw.app.MainActivity")
tap("Continue")
tap("Scan QR or setup code")
tap("Enter setup code")
root, _ = wait_for("Use setup code")
field = next((node for node in root.iter("node")
              if node.get("class") == "android.widget.EditText"), None)
if field is None:
    raise RuntimeError("setup code input field missing")
left, top, right, bottom = map(int, re.findall(r"\d+", field.get("bounds")))
run("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))
run("shell", "input", "text", setup_code)
tap("Use setup code")
wait_for("Connect to this Gateway?")
tap("Connect")
wait_for("Gateway paired", timeout=60)
tap("Continue")
for _ in range(4):
    deadline = time.monotonic() + 60
    next_label = None
    while time.monotonic() < deadline:
        root, _ = tree()
        if root is not None:
            if find(root, "Show Sidebar") is not None:
                next_label = "done"
                break
            for candidate in ("Approve access and continue", "Continue"):
                node = find(root, candidate)
                if node is not None and node.get("enabled") == "true":
                    next_label = candidate
                    break
        if next_label is not None:
            break
        time.sleep(0.5)
    if next_label is None:
        raise RuntimeError("onboarding stalled before the chat screen")
    if next_label == "done":
        break
    tap(next_label)
wait_for("Show Sidebar")

# Open the harness-created session whose cwd is a non-Git directory while the
# agent workspace is a Git checkout.
tap("Show Sidebar")
tap("Threads")
wait_for("Recent")
tap(session_title)
wait_for("Chat actions")
capture(f"{phase}-chat", required=("Chat actions",))
tap("Chat actions")
capture(f"{phase}-menu", required=(expected_label,), absent=(other_label,))

result = {
    "phase": phase,
    "expected_label": expected_label,
    "other_label": other_label,
    "assertions": {"expected_present": True, "other_absent": True},
    "session_title": session_title,
    "captured_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
}
(output / "ui-result.json").write_text(json.dumps(result, indent=2) + "\n")
print(f"{phase}: menu proof captured", flush=True)
