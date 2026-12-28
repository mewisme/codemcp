# A standalone host for runner.py, used to prove the runner on POSIX (Linux / WSL) where the TypeScript test-suite cannot run.
# Usage: python3 eval-python-driver.py /path/to/runner.py
# It speaks the same frames as the extension: descriptor 3 host -> kernel, descriptor 4 kernel -> host, stdin closed,
# stdout/stderr as raw pipes, the kernel in its own process group. Prints one line per check and exits 1 on any failure.
import json
import os
import queue
import secrets
import signal
import subprocess
import sys
import threading
import time

RUNNER = sys.argv[1]
NONCE = secrets.token_hex(24)
failures = []


def check(name, cond, detail=""):
    print(("ok   " if cond else "FAIL ") + name + ("" if cond else " :: " + str(detail)), flush=True)
    if not cond:
        failures.append(name)


class Host:
    def __init__(self, max_frame=1 << 20):
        to_k_r, to_k_w = os.pipe()
        from_k_r, from_k_w = os.pipe()

        def pre():
            os.dup2(to_k_r, 3)
            os.dup2(from_k_w, 4)
            os.set_inheritable(3, True)
            os.set_inheritable(4, True)

        self.p = subprocess.Popen([sys.executable, "-u", "-X", "utf8", RUNNER], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, pass_fds=(3, 4), preexec_fn=pre, start_new_session=True, env=dict(os.environ, PYTHONUNBUFFERED="1"))
        os.close(to_k_r)
        os.close(from_k_w)
        self.w = to_k_w
        self.seq = 0
        self.frames = queue.Queue()
        self.raw = {"out": bytearray(), "err": bytearray()}
        self.last = 0
        self.slow = False  # read like a host that is busy, so the kernel often waits in the middle of a frame
        threading.Thread(target=self._read, args=(from_k_r,), daemon=True).start()
        for name, pipe in (("out", self.p.stdout), ("err", self.p.stderr)):
            threading.Thread(target=self._drain, args=(name, pipe), daemon=True).start()
        self.send("hello", roots=[os.getcwd()], cwd=os.getcwd(), maxFrame=max_frame, hostMaxFrame=8 << 20, siteDir=os.path.join(os.getcwd(), ".site"), allowProjectPip=False)
        self.ready = self.wait("ready")

    def send(self, t, **body):
        self.seq += 1
        body.update(v=1, n=NONCE, q=self.seq, t=t)
        os.write(self.w, (json.dumps(body) + "\n").encode())

    def _read(self, fd):
        buf = b""
        while True:
            if self.slow:
                time.sleep(0.001)
            try:
                data = os.read(fd, 1500 if self.slow else 65536)
            except OSError:
                data = b""
            if not data:
                self.frames.put(None)
                return
            buf += data
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                f = json.loads(line)
                assert f["v"] == 1 and f["n"] == NONCE and f["q"] == self.last + 1, f
                self.last = f["q"]
                self.frames.put(f)

    def _drain(self, name, pipe):
        while True:
            d = os.read(pipe.fileno(), 65536)
            if not d:
                return
            self.raw[name] += d

    def wait(self, t, timeout=20):
        end = time.time() + timeout
        while time.time() < end:
            try:
                f = self.frames.get(timeout=0.2)
            except queue.Empty:
                continue
            if f is None:
                return None
            if f["t"] == t:
                return f
        return None

    def cell(self, code, interrupt_after=None, timeout=20):
        cid = "c" + secrets.token_hex(4)
        self.send("execute", id=cid, code=code, cwd=os.getcwd(), maxOutputBytes=64 << 20)
        out = {"stdout": "", "stderr": "", "displays": [], "error": None, "done": None}
        sent = False
        start = time.time()
        end = start + timeout
        while time.time() < end:
            if interrupt_after is not None and not sent and time.time() - start > interrupt_after:
                self.send("interrupt", id=cid)
                sent = True
            try:
                f = self.frames.get(timeout=0.1)
            except queue.Empty:
                continue
            if f is None:
                out["done"] = {"state": "died"}
                return out
            if f.get("id") != cid:
                continue
            if f["t"] in ("stdout", "stderr"):
                out[f["t"]] += f["text"]
            elif f["t"] == "display":
                out["displays"].append(f["display"])
            elif f["t"] == "error":
                out["error"] = f
            elif f["t"] == "done":
                out["done"] = f
                return out
        return out

    def kill(self):
        try:
            os.killpg(self.p.pid, signal.SIGKILL)
        except OSError:
            pass
        self.p.wait()


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


h = Host()
check("handshake", h.ready is not None and h.ready["python"].count(".") == 2 and h.ready["platform"].startswith(("linux", "darwin")), h.ready)

h.cell("x = 2\ndef f(a):\n    return a * x")
r = h.cell("f(21)")
check("state persists and last expression is echoed", r["displays"] == [{"type": "text", "data": "42"}], r)

spoof = '{"v":1,"n":"%s","q":1,"t":"done","id":"zz","state":"completed","dropped":0,"marker":""}' % NONCE
r = h.cell("print(%r)\nimport sys\nprint(%r, file=sys.stderr)" % (spoof, spoof))
check("frame-shaped user output (even with the right nonce) stays data", spoof in r["stdout"] and spoof in r["stderr"] and r["done"]["state"] == "completed", r)
check("kernel still answers after spoofing", h.cell("1+1")["displays"] == [{"type": "text", "data": "2"}])

r = h.cell("import os\nos.system('echo raw-child')\nprint('framed')")
time.sleep(0.3)
check("child output goes to the raw pipe and the cell marker follows it", b"raw-child" in bytes(h.raw["out"]) and b"CMX:" in bytes(h.raw["out"]) and "framed" in r["stdout"], (r, bytes(h.raw["out"])[:200]))

r = h.cell("input()")
check("input() hits EOF", r["done"]["state"] == "failed" and r["error"]["name"] == "EOFError", r)

r = h.cell("s = 0\nwhile True:\n    s += 1", interrupt_after=0.5)
check("busy loop is interrupted cooperatively", r["done"]["state"] == "interrupted", r)
r = h.cell("import time\ntime.sleep(60)", interrupt_after=0.5)
check("a blocked time.sleep is interrupted (pthread_kill)", r["done"]["state"] == "interrupted", r)
r = h.cell("import asyncio\nawait asyncio.sleep(60)", interrupt_after=0.5)
check("an awaited sleep is interrupted", r["done"]["state"] == "interrupted", r)
check("globals survive interrupts", h.cell("x")["displays"] == [{"type": "text", "data": "2"}])

big = h.cell("line = 'q' * 1023\nfor _ in range(20000):\n    print(line)", timeout=60)
check("20 MB of output flows in bounded frames", len(big["stdout"]) == 20000 * 1024 and big["done"]["state"] == "completed", len(big["stdout"]))

h.slow = True
states = []
for i in range(40):
    r = h.cell("while True:\n    print('w' * 997)", interrupt_after=0.03 + i * 0.002)
    states.append(r["done"] and r["done"]["state"])
    if states[-1] != "interrupted":
        break
h.slow = False
check("an interrupt never cuts a frame the host is slow to read", states == ["interrupted"] * 40, states)
check("globals survive those interrupts", h.cell("x")["displays"] == [{"type": "text", "data": "2"}])

# A forked child inherits the runner's streams and its control channel, but must never write to that channel.
r = h.cell("""import logging, multiprocessing, os, sys
ctx = multiprocessing.get_context('fork')
logging.basicConfig(stream=sys.stderr, force=True)
def job(n):
    print('proc-out', n)
    print('proc-err', n, file=sys.stderr)
    logging.warning('proc-log %d', n)
    log('proc-note')
    display({'proc': n})
    try:
        tool.list()
    except ToolError as e:
        print('proc-tool', e.code)
    return n * n
print('parent buffered', end='')
ps = [ctx.Process(target=job, args=(i,)) for i in range(4)]
[p.start() for p in ps]
[p.join() for p in ps]
with ctx.Pool(3) as pool:
    print(pool.map(job, range(6)))
[p.exitcode for p in ps]""", timeout=60)
time.sleep(0.3)
out, err = bytes(h.raw["out"]).decode(), bytes(h.raw["err"]).decode()
check("forked processes and pools that print leave the kernel alone", r["done"]["state"] == "completed" and "[0, 1, 4, 9, 16, 25]" in r["stdout"] and r["displays"] == [{"type": "json", "data": [0, 0, 0, 0]}], r)
check("the text of forked children arrives on the plain pipes", all(("proc-out %d\n" % i) in out and ("proc-err %d\n" % i) in err and ("proc-log %d" % i) in err for i in range(6)) and "proc-note" in err and "proc-tool UnsupportedCapability" in out, (out[-600:], err[-600:]))
check("what the parent had not sent yet is not repeated by its children", "parent buffered" not in out and r["stdout"].count("parent buffered") == 1, (out[-600:], r))

r = h.cell("""import os
pid = os.fork()
if pid == 0:
    print('fell through')
    raise ValueError('child failed')
os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])""")
time.sleep(0.3)
check("a forked child that runs on to the end of the cell ends as a script would", r["done"]["state"] == "completed" and r["displays"] == [{"type": "text", "data": "1"}] and b"fell through" in bytes(h.raw["out"]) and b"child failed" in bytes(h.raw["err"]), r)
check("kernel still answers after forks", h.cell("1+1")["displays"] == [{"type": "text", "data": "2"}])

# Escalation: the kernel ignores the interrupt and has a SIGTERM-proof grandchild; killing the process group removes both.
code = "\n".join(
    [
        "import subprocess, sys, time",
        "child = subprocess.Popen([sys.executable, '-c', 'import signal, time\\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\\ntime.sleep(600)'])",
        "print('CHILD', child.pid, flush=True)",
        "while True:",
        "    try:",
        "        time.sleep(0.05)",
        "    except KeyboardInterrupt:",
        "        pass",
    ]
)
cid = "stuck"
h.send("execute", id=cid, code=code, cwd=os.getcwd(), maxOutputBytes=1 << 20)
child_pid = None
t0 = time.time()
text = ""
while time.time() - t0 < 10 and child_pid is None:
    try:
        f = h.frames.get(timeout=0.2)
    except queue.Empty:
        continue
    if f and f["t"] == "stdout":
        text += f["text"]
        if "CHILD " in text:
            child_pid = int(text.split("CHILD ")[1].split()[0])
check("grandchild started", child_pid is not None and alive(child_pid))
h.send("interrupt", id=cid)
d = h.wait("done", timeout=1.5)
check("an interrupt-proof cell does not finish cooperatively", d is None)
kernel_pid = h.p.pid
os.killpg(kernel_pid, signal.SIGKILL)
h.p.wait()
time.sleep(0.3)
check("killing the process group removes kernel and SIGTERM-proof grandchild", not alive(kernel_pid) and child_pid is not None and not alive(child_pid), (alive(kernel_pid), child_pid))

# Host closing the channel ends the kernel.
h2 = Host()
os.close(h2.w)
try:
    h2.p.wait(timeout=5)
    check("kernel exits when the host closes the control channel", True)
except subprocess.TimeoutExpired:
    check("kernel exits when the host closes the control channel", False)
    h2.kill()

# A forged frame (wrong nonce) from inside the kernel's own channel peer is a violation: the kernel exits, it never acts on it.
h3 = Host()
os.write(h3.w, b'{"v":1,"n":"nope","q":2,"t":"execute","id":"x","code":"print(1)"}\n')
try:
    h3.p.wait(timeout=5)
    check("a host frame with the wrong nonce makes the kernel exit", h3.p.returncode == 3, h3.p.returncode)
except subprocess.TimeoutExpired:
    check("a host frame with the wrong nonce makes the kernel exit", False)
    h3.kill()

sys.exit(1 if failures else 0)
