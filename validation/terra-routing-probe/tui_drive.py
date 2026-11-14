# Drives the real standalone TUI (`opencode --standalone <project>`) in a pseudo-terminal:
# waits for the UI, types one message, waits, then captures the screen text and kills the process
# group. Invoked by probe.ts with `python3 -I`. Arguments:
#   project_dir env_json_file output_file settle_seconds
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

project, env_file, out_file, settle = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
env = json.load(open(env_file))
ANSI = re.compile(rb"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[=>()][0-9A-Za-z]?")

pid, fd = pty.fork()
if pid == 0:
    os.chdir(project)
    os.execvpe("opencode", ["opencode", "--standalone", project], env)

fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
captured = bytearray()


def pump(seconds):
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.2)
        if fd in r:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                return False
            if not chunk:
                return False
            captured.extend(chunk)
    return True


alive = pump(12)  # startup, plugin activation, UI draw
if alive:
    os.write(fd, b"hello from tui probe")
    pump(1)
    os.write(fd, b"\r")
alive = pump(settle)

with open(out_file, "wb") as f:
    f.write(ANSI.sub(b"", bytes(captured)))

try:
    os.killpg(pid, signal.SIGINT)
    pump(2)
    os.killpg(pid, signal.SIGKILL)
except (ProcessLookupError, PermissionError):
    pass
try:
    os.waitpid(pid, 0)
except ChildProcessError:
    pass
print(json.dumps({"alive_after_settle": alive, "bytes": len(captured), "screen": out_file}))
