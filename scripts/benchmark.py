"""Run a Node benchmark exclusively across linked Git worktrees on macOS and Linux."""
import fcntl
import os
from pathlib import Path
import subprocess
import sys

if len(sys.argv) < 2:
    sys.exit("Usage: python3 scripts/benchmark.py [node options] tests/performance/NAME.mjs")

common = subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).rstrip("\n")
with (Path(common) / "openrelay-benchmark.lock").open("a") as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("Waiting for another OpenRelay benchmark to finish…", file=sys.stderr, flush=True)
        fcntl.flock(lock, fcntl.LOCK_EX)
    # Keep the lock through exec. The OS releases it even if Node is interrupted.
    os.set_inheritable(lock.fileno(), True)
    os.execvp("node", ["node", *sys.argv[1:]])
