"""Exercise terminal input on a disposable daemon, including a daemon restart."""
import json
import os
from pathlib import Path
import shlex
import socket
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.request

root = Path(tempfile.mkdtemp(prefix="terminal-input-")).resolve()
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
base = f"http://127.0.0.1:{port}"
config = root / "config.toml"
config.write_text(f'''owner="fixture"
listen="127.0.0.1:{port}"
workspace={json.dumps(str(root))}
[limits]
min_free_bytes=0
[paths]
database={json.dumps(str(root / "state.sqlite3"))}
artifacts={json.dumps(str(root / "artifacts"))}
attachments={json.dumps(str(root / "attachments"))}
''')
legacy = root / "legacy.sqlite3"
with sqlite3.connect(legacy) as db:
    db.executescript("CREATE TABLE threads(slack_user TEXT,channel TEXT,root_ts TEXT,codex_thread_id TEXT); CREATE TABLE pending_context(thread_id TEXT,message_ts TEXT,question TEXT,answer TEXT); CREATE TABLE dashboard(singleton INTEGER,channel TEXT,message_ts TEXT)")
echo = root / "echo.py"
captured = root / 'captured'
captured.write_bytes(b'')
echo.write_text('''import os,tty
tty.setraw(0)
os.write(1,b'\\x1b[?2004hINPUT_READY\\r\\n')
while True:
    byte=os.read(0,1)
    if byte==b'\\x04': break
    with open('captured','ab',buffering=0) as log: log.write(byte)
    os.write(1,('BYTE_'+byte.hex()+'\\r\\n').encode())
''')
env = {key: os.environ[key] for key in ("PATH", "LD_LIBRARY_PATH") if key in os.environ}
env.update(HOME=str(root), LANG="C.UTF-8", SHELL="/bin/bash", OXROUTE_CONFIG=str(config), CODEX_HOME=str(root / "codex"), CODEX_SLACK_DATABASE=str(legacy), OXROUTE_CODEX_URL="ws://127.0.0.1:9", OXROUTE_CODEX_CLI="/bin/false")

def api(path, body=None):
    request = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)

log = (root / "daemon.log").open("wb")
daemon = None
def launch():
    global daemon
    daemon = subprocess.Popen([os.environ["TEST_DAEMON"]], env=env, stdout=log, stderr=log)
    for _ in range(100):
        try:
            api("/api/health")
            return
        except OSError:
            assert daemon.poll() is None, root
            time.sleep(.05)
    raise AssertionError(f"Daemon did not become healthy: {root}")

try:
    launch()
    agent = api("/api/agents", {})["id"]
    terminal = api("/api/terminals", {"agentId": agent})["terminal"]["id"]
    path = "/api/terminals/" + terminal
    after = 0
    def send(text):
        api(path + "/input", {"agentId": agent, "data": text})
    def read_until(marker):
        global after
        received = b""
        deadline = time.monotonic() + 5
        while marker not in received:
            assert time.monotonic() < deadline, (marker, received[-300:])
            row = api(path + f"?after={after}&wait=true")
            after = row["end"]
            received += bytes(row["bytes"])
        return received
    send(shlex.join([sys.executable, str(echo)]) + "\r")
    read_until(b"INPUT_READY")
    timings = []
    for stage in ("created", "reattached"):
        if stage == "reattached":
            daemon.terminate()
            daemon.wait(timeout=10)
            launch()
            after = 0
            read_until(b"INPUT_READY")
        samples = {}
        for name, text in (("letter", "x"), ("escape", "\x1b")):
            samples[name] = []
            for _ in range(5):
                start = time.monotonic()
                send(text)
                read_until(("BYTE_" + text.encode().hex()).encode())
                samples[name].append((time.monotonic() - start) * 1000)
        assert statistics.median(samples["escape"]) < max(150, statistics.median(samples["letter"]) + 100), samples
        timings.append({"stage": stage, "samplesMs": samples})
    for sequence in ("\x1b[A", "\x1bx", "é", "\x1b[200~paste\x1b[201~"):
        before = captured.stat().st_size
        send(sequence)
        for _ in range(100):
            if captured.stat().st_size >= before + len(sequence.encode()): break
            time.sleep(.01)
        assert captured.read_bytes()[before:] == sequence.encode(), sequence
    send("\x04")
    saved = root / "saved.txt"
    send("vim -Nu NONE -n " + shlex.quote(str(saved)) + "\r")
    time.sleep(.2)
    send("i" + "j" * 40)
    send("\x1b")
    time.sleep(.04)
    send(":wq\r")
    for _ in range(100):
        if saved.exists(): break
        time.sleep(.03)
    assert saved.read_text() == "j" * 40 + "\n"
    result = {"root": str(root), "timings": timings, "sequenceCases": 4, "vimSavedKeys": 40}
    (root / "result.json").write_text(json.dumps(result, indent=2))
    print(json.dumps(result))
finally:
    if daemon and daemon.poll() is None:
        daemon.terminate()
        daemon.wait(timeout=10)
    subprocess.run(["tmux", "-L", f"oxroute-terminals-127.0.0.1_{port}", "kill-server"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    log.close()
