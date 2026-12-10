# CodeMCP Eval: the Python kernel. Standard library only; runs under CPython 3.9 - 3.14.
#
# The host starts `python -u runner.py` with stdin closed (the null device), stdout/stderr as plain pipes and two inherited
# descriptors as the private control channel: 3 carries frames from the host, 4 carries frames to the host (one pipe per
# direction: on Windows a blocked synchronous read on a duplex pipe would stall every write on it). Control frames are NDJSON on that channel only:
#   {"v":1,"n":<nonce>,"q":<seq>,"t":<type>, ...}
# The nonce arrives in the first host frame (`hello`), never through argv or the environment. Everything user code prints is
# carried as `stdout`/`stderr` frames (so it is data, whatever it looks like), and output of child processes goes to the real
# stdout/stderr pipes, which the host never parses as frames.
#
# This is not a sandbox: cells are arbitrary Python running with the permissions of the user that started the editor.
import ast
import asyncio
import base64
import builtins
import codecs
import importlib
import importlib.util
import inspect
import io
import json
import linecache
import os
import re
import secrets
import shlex
import shutil
import signal
import site
import subprocess
import sys
import threading
import time
import timeit
import traceback
import types
import queue

FRAME_VERSION = 1
_SELF = os.path.abspath(__file__)
_PIP_STATUS_LINES = 4000
_MAX_REPR = 100000
_TABLE_ROWS = 200
_MARKER_PREFIX = b"\x00\x1eCMX:"
_MARKER_SUFFIX = b"\x1e\x00"
_RESULT = "__codemcp_result__"


class MagicError(Exception):
    """Raised for a magic that is unknown, unsupported or refused."""


class _FrameTooLarge(Exception):
    pass


def _die(code):
    try:
        sys.__stderr__.flush()
    except Exception:
        pass
    os._exit(code)


def _write_all(fd, data):
    view = memoryview(data)
    while len(view) > 0:
        n = os.write(fd, view)
        view = view[n:]


class _Control:
    """Frames to the host. One lock keeps the sequence number and the bytes in the same order."""

    def __init__(self, fd):
        self.fd = fd
        self.lock = threading.Lock()
        self.nonce = ""
        self.seq = 0
        self.max_frame = 65536

    def send(self, ftype, **body):
        with self.lock:
            body["v"] = FRAME_VERSION
            body["n"] = self.nonce
            body["q"] = self.seq + 1
            body["t"] = ftype
            data = (json.dumps(body, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8", "replace")
            if len(data) > self.max_frame:
                raise _FrameTooLarge()
            self.seq += 1
            try:
                _write_all(self.fd, data)
            except OSError:
                _die(0)  # the host is gone


class _Output:
    """Orders stdout, stderr and every other frame; chunks text; enforces the per-cell output budget."""

    def __init__(self, ctl):
        self.ctl = ctl
        self.lock = threading.Lock()
        self.parts = []
        self.size = 0
        self.cell = None
        self.budget = None
        self.dropped = 0
        self.chunk = 16384

    def begin(self, cell, budget):
        with self.lock:
            self.cell = cell
            self.budget = budget
            self.dropped = 0

    def end(self):
        with self.lock:
            self._flush()
            dropped = self.dropped
            self.cell = None
            return dropped

    def write(self, stream, text):
        if not text:
            return
        with self.lock:
            if self.cell is None:
                return
            if self.budget is not None:
                cost = len(text) if text.isascii() else len(text.encode("utf-8", "replace"))
                if cost > self.budget:
                    keep = text.encode("utf-8", "replace")[: self.budget].decode("utf-8", "ignore")
                    self.dropped += cost - len(keep.encode("utf-8", "replace"))
                    self.budget = 0
                    text = keep
                    if not text:
                        return
                else:
                    self.budget -= cost
            if self.parts and self.parts[-1][0] == stream:
                self.parts[-1][1].append(text)
            else:
                self.parts.append((stream, [text]))
            self.size += len(text)
            if self.size >= 32768:
                self._flush()

    def _flush(self):
        parts, self.parts, self.size = self.parts, [], 0
        for stream, chunks in parts:
            text = "".join(chunks)
            for i in range(0, len(text), self.chunk):
                self.ctl.send(stream, id=self.cell, text=text[i : i + self.chunk])

    def flush(self):
        with self.lock:
            self._flush()

    def emit(self, ftype, **body):
        """Sends one non-text frame after everything printed before it."""
        with self.lock:
            self._flush()
            if "id" not in body:
                body["id"] = self.cell
            self.ctl.send(ftype, **body)


class _BinaryOut(io.RawIOBase):
    def __init__(self, out, name):
        self._out, self._name = out, name

    def writable(self):
        return True

    def write(self, b):
        self._out.write(self._name, bytes(b).decode("utf-8", "replace"))
        return len(b)

    def flush(self):
        self._out.flush()


class _Stream(io.TextIOBase):
    """sys.stdout / sys.stderr of cells: text goes to the control channel, ordered with everything else."""

    def __init__(self, out, name, fd):
        self._out, self._name, self._fd = out, name, fd
        self._buffer = _BinaryOut(out, name)

    @property
    def encoding(self):
        return "utf-8"

    @property
    def errors(self):
        return "replace"

    @property
    def buffer(self):
        return self._buffer

    @property
    def closed(self):
        return False

    def close(self):
        pass

    def writable(self):
        return True

    def isatty(self):
        return False

    def fileno(self):
        return self._fd

    def write(self, s):
        if not isinstance(s, str):
            raise TypeError("write() argument must be str, not %s" % type(s).__name__)
        self._out.write(self._name, s)
        return len(s)

    def flush(self):
        self._out.flush()


class _NullIn(io.TextIOBase):
    """stdin: always at end of input, whatever calls close()."""

    def readable(self):
        return True

    def read(self, size=-1):
        return ""

    def readline(self, size=-1):
        return ""

    def close(self):
        pass

    @property
    def closed(self):
        return False

    def isatty(self):
        return False


def _depth_ok(obj, limit):
    stack = [(obj, 0)]
    seen = 0
    while stack:
        o, d = stack.pop()
        if d > limit:
            return False
        seen += 1
        if seen > 200000:
            return False
        if isinstance(o, dict):
            stack.extend((v, d + 1) for v in o.values())
        elif isinstance(o, (list, tuple)):
            stack.extend((v, d + 1) for v in o)
    return True


def _clip(text, limit=_MAX_REPR):
    if len(text) <= limit:
        return text
    return text[:limit] + "\n... [%d more characters not shown]" % (len(text) - limit)


def _fmt_time(seconds):
    if seconds >= 1:
        return "%.3g s" % seconds
    if seconds >= 1e-3:
        return "%.3g ms" % (seconds * 1e3)
    if seconds >= 1e-6:
        return "%.3g us" % (seconds * 1e6)
    return "%.3g ns" % (seconds * 1e9)


_MAGIC_LINE = re.compile(r"^(\s*)%([A-Za-z_]\w*)(?:[ \t]+(.*))?$")
_SHELL_LINE = re.compile(r"^(\s*)!(.*)$")
_CELL_MAGIC = re.compile(r"^\s*%%([A-Za-z_]\w*)[ \t]*(.*)$")
_LINE_MAGICS = ("pip", "load", "run", "cd", "pwd", "ls", "env", "time", "timeit", "who", "whos", "reset", "matplotlib")
_CELL_MAGICS = ("time", "timeit", "bash", "sh")


def _has_magic(src):
    for line in src.splitlines():
        if _MAGIC_LINE.match(line) or _SHELL_LINE.match(line):
            return True
    return False


def _transform_magics(src):
    out = []
    for line in src.splitlines(True):
        body = line.rstrip("\r\n")
        eol = line[len(body):]
        m = _MAGIC_LINE.match(body)
        if m:
            out.append("%s__codemcp_magic__(%r, %r)%s" % (m.group(1), m.group(2), (m.group(3) or "").strip(), eol))
            continue
        m = _SHELL_LINE.match(body)
        if m:
            out.append("%s__codemcp_magic__(%r, %r)%s" % (m.group(1), "!", m.group(2).strip(), eol))
            continue
        out.append(line)
    return "".join(out)


def _split_args(text):
    if os.name == "nt":
        text = text.replace("\\", "\\\\")
    return shlex.split(text, posix=True)


class _Kernel:
    def __init__(self, ctl, out):
        self.ctl = ctl
        self.out = out
        self.main_ident = threading.get_ident()
        self.user = types.ModuleType("__main__")
        self.g = self.user.__dict__
        self.cell_no = 0
        self.cell_id = None
        self.running = False
        self.interrupt_requested = False
        self.last_cwd = None
        self.loop = None
        self.roots = []
        self.site_dir = None
        self.allow_project_pip = False
        self.initial_cwd = os.getcwd()
        self.initial_env = dict(os.environ)
        self.raw_out = os.dup(1)
        self.raw_err = os.dup(2)
        self.sources = []
        self.done_sent = False
        self.bridge = None
        self._reinit_globals()

    # ---- state ---------------------------------------------------------------------------------------------------
    def _reinit_globals(self):
        self.g.clear()
        self.g.update({"__name__": "__main__", "__doc__": None, "__package__": None, "__spec__": None, "__loader__": None})
        sys.modules["__main__"] = self.user

    def reset(self):
        self._reinit_globals()
        try:
            os.chdir(self.initial_cwd)
        except OSError:
            pass
        self.last_cwd = None
        if self.bridge is not None:
            self.bridge.reset()
        os.environ.clear()
        os.environ.update(self.initial_env)
        self._new_loop()
        import gc

        gc.collect()

    def _new_loop(self):
        if self.loop is not None and not self.loop.is_running():
            try:
                self.loop.close()
            except Exception:
                pass
        self.loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self.loop)

    # ---- running a cell ------------------------------------------------------------------------------------------
    def _register(self, filename, src):
        linecache.cache[filename] = (len(src), None, src.splitlines(True), filename)
        if filename in self.sources:
            self.sources.remove(filename)
        self.sources.append(filename)
        while len(self.sources) > 100:
            linecache.cache.pop(self.sources.pop(0), None)

    def _compile(self, src, filename):
        flags = ast.PyCF_ALLOW_TOP_LEVEL_AWAIT
        tree = compile(src, filename, "exec", flags=ast.PyCF_ONLY_AST | flags, dont_inherit=True)
        has_value = bool(tree.body) and isinstance(tree.body[-1], ast.Expr)
        if has_value:
            # The value of a trailing expression is parked in a hidden name so the whole cell is one unit (one coroutine when it awaits).
            last = tree.body[-1]
            store = ast.Assign(targets=[ast.Name(id=_RESULT, ctx=ast.Store())], value=last.value)
            tree.body[-1] = ast.copy_location(store, last)
            ast.fix_missing_locations(tree)
        return compile(tree, filename, "exec", flags=flags, dont_inherit=True), has_value

    def _run_coro(self, coro):
        task = self.loop.create_task(coro)
        try:
            return self.loop.run_until_complete(task)
        except BaseException:
            if not task.done():
                task.cancel()
                try:
                    self.loop.run_until_complete(asyncio.gather(task, return_exceptions=True))
                except BaseException:
                    pass
            raise

    def _eval(self, code):
        value = eval(code, self.g)
        if code.co_flags & inspect.CO_COROUTINE:
            value = self._run_coro(value)
        return value

    def run_source(self, src, filename, echo=True):
        m = _CELL_MAGIC.match(src.split("\n", 1)[0].rstrip("\r"))
        if m:
            rest = src.split("\n", 1)[1] if "\n" in src else ""
            return self._cell_magic(m.group(1), m.group(2).strip(), rest, filename)
        try:
            code, has_value = self._compile(src, filename)
        except SyntaxError:
            if not _has_magic(src):
                raise
            code, has_value = self._compile(_transform_magics(src), filename)
        self.g.pop(_RESULT, None)
        try:
            self._eval(code)
            value = self.g.get(_RESULT)
        finally:
            self.g.pop(_RESULT, None)
        if has_value and echo and value is not None and not src.rstrip().endswith(";"):
            self.show(value)

    def execute(self, cell_id, code, title, cwd, budget):
        self.cell_no += 1
        name = "<cell:%d>" % self.cell_no
        if isinstance(title, str) and title.strip():
            name = "<%s>" % re.sub(r"[^\w .:/+-]", "_", title.strip())[:80]
        self._register(name, code)
        self.cell_id = cell_id
        self.interrupt_requested = False
        self.done_sent = False
        if self.bridge is not None:
            self.bridge.begin_cell()
        self.out.begin(cell_id, budget)
        state, error, exit_code = "completed", None, None
        asyncio.set_event_loop(self.loop)
        try:
            if cwd and cwd != self.last_cwd:
                try:
                    os.chdir(cwd)
                    self.last_cwd = cwd
                except OSError as e:
                    raise RuntimeError("cannot start in the working directory: %s" % e.strerror)
            self.running = True
            self.ctl_started()
            self.run_source(code, name)
        except KeyboardInterrupt as e:
            self.running = False
            if self.interrupt_requested:
                state = "interrupted"
            else:
                state, error = "failed", self.describe(e)
        except SystemExit as e:
            self.running = False
            c = e.code
            if c is None or c == 0:
                exit_code = 0
            elif isinstance(c, int):
                state, exit_code = "failed", c
                error = {"name": "SystemExit", "message": "exit status %d" % c}
            else:
                state, exit_code = "failed", 1
                error = {"name": "SystemExit", "message": _clip(str(c), 4000)}
        except BaseException as e:
            self.running = False
            state, error = "failed", self.describe(e)
        finally:
            self.running = False
        try:
            if state != "interrupted":
                self.show_figures()
        except BaseException:
            pass
        self.finish(cell_id, state, error, exit_code)

    def ctl_started(self):
        self.out.emit("started", id=self.cell_id)

    def finish(self, cell_id, state, error, exit_code):
        if self.done_sent:
            return
        self.done_sent = True
        for stream in (sys.stdout, sys.stderr):
            try:
                stream.flush()
            except Exception:
                pass
        if self.bridge is not None:
            self.bridge.end_cell()
        if error is not None:
            self.out.emit("error", id=cell_id, **error)
        dropped = self.out.end()
        marker = secrets.token_hex(16)
        raw = _MARKER_PREFIX + marker.encode("ascii") + _MARKER_SUFFIX
        for fd in (self.raw_out, self.raw_err):
            try:
                _write_all(fd, raw)
            except OSError:
                pass
        body = {"id": cell_id, "state": state, "dropped": dropped, "marker": marker}
        if exit_code is not None:
            body["exitCode"] = exit_code
        self.ctl.send("done", **body)

    def describe(self, e):
        te = traceback.TracebackException.from_exception(e)
        self._scrub(te, set())
        text = "".join(te.format())
        if len(text) > 65536:
            text = "... [traceback shortened]\n" + text[-65536:]
        return {"name": type(e).__name__, "message": _clip(str(e), 8000), "traceback": text}

    def _scrub(self, te, seen):
        if id(te) in seen:
            return
        seen.add(id(te))
        te.stack = traceback.StackSummary.from_list([fs for fs in te.stack if os.path.abspath(fs.filename) != _SELF])
        for sub in (te.__cause__, te.__context__):
            if sub is not None:
                self._scrub(sub, seen)

    # ---- displays ------------------------------------------------------------------------------------------------
    def emit_display(self, d):
        try:
            self.out.emit("display", display=d)
        except _FrameTooLarge:
            text = d.get("data") if d.get("type") == "text" else None
            note = "[%s display omitted: larger than the control frame limit]" % d.get("type", "?")
            if isinstance(text, str):
                note = _clip(text, 4000) + "\n" + note
            try:
                self.out.emit("display", display={"type": "text", "data": note})
            except _FrameTooLarge:
                pass

    def show(self, obj):
        d = self.classify(obj)
        if d is not None:
            self.emit_display(d)

    def classify(self, obj):
        if obj is None:
            return None
        t = type(obj)
        root = (t.__module__ or "").split(".")[0]
        try:
            if root == "pandas" and hasattr(obj, "to_json") and hasattr(obj, "columns"):
                head = obj.head(_TABLE_ROWS)
                parsed = json.loads(head.to_json(orient="split", date_format="iso", default_handler=str))
                return {"type": "table", "title": "DataFrame", "data": {"columns": [str(c) for c in parsed["columns"]], "rows": parsed["data"], "shape": [int(obj.shape[0]), int(obj.shape[1])], "truncated": int(obj.shape[0]) > _TABLE_ROWS}}
            if root == "polars" and t.__name__ == "DataFrame":
                head = obj.head(_TABLE_ROWS)
                rows = json.loads(json.dumps([list(r) for r in head.rows()], default=str, allow_nan=False))
                return {"type": "table", "title": "DataFrame", "data": {"columns": [str(c) for c in head.columns], "rows": rows, "shape": [int(obj.height), int(obj.width)], "truncated": int(obj.height) > _TABLE_ROWS}}
            if root == "PIL" and hasattr(obj, "save") and hasattr(obj, "mode") and hasattr(obj, "size"):
                buf = io.BytesIO()
                obj.save(buf, "PNG")
                return self.image(buf.getvalue(), "image/png")
            if root == "matplotlib":
                fig = obj if hasattr(obj, "savefig") else getattr(obj, "figure", None)
                if fig is not None and hasattr(fig, "savefig"):
                    buf = io.BytesIO()
                    fig.savefig(buf, format="png", dpi=100, bbox_inches="tight")
                    return self.image(buf.getvalue(), "image/png")
        except Exception as e:
            return {"type": "text", "data": "[%s display failed: %s]\n%s" % (root, type(e).__name__, _clip(repr(obj), 2000))}
        if isinstance(obj, (dict, list)):
            try:
                if _depth_ok(obj, 20):
                    text = json.dumps(obj, allow_nan=False, ensure_ascii=False)
                    if len(text) < self.ctl.max_frame // 8:
                        return {"type": "json", "data": obj}
            except (TypeError, ValueError, RecursionError):
                pass
        try:
            return {"type": "text", "data": _clip(repr(obj))}
        except BaseException as e:
            if isinstance(e, (KeyboardInterrupt, SystemExit)):
                raise
            return {"type": "text", "data": "<%s: repr failed with %s>" % (type(obj).__name__, type(e).__name__)}

    def image(self, data, mime):
        b64 = base64.b64encode(data).decode("ascii")
        return {"type": "image", "mime": mime, "data": b64}

    def show_figures(self):
        plt = sys.modules.get("matplotlib.pyplot")
        if plt is None:
            return
        for num in list(plt.get_fignums()):
            fig = plt.figure(num)
            buf = io.BytesIO()
            fig.savefig(buf, format="png", dpi=100, bbox_inches="tight")
            self.emit_display(self.image(buf.getvalue(), "image/png"))
        plt.close("all")

    # ---- magics --------------------------------------------------------------------------------------------------
    def magic(self, name, rest):
        if name == "!":
            return self._shell(rest)
        if name not in _LINE_MAGICS:
            raise MagicError("unknown magic %%%s; supported: %s" % (name, ", ".join("%" + n for n in _LINE_MAGICS) + ", !cmd"))
        return getattr(self, "_m_" + name)(rest)

    def _cell_magic(self, name, args, body, filename):
        if name == "time":
            return self._timed(lambda: self.run_source("\n" + body, filename))
        if name == "timeit":
            return self._m_timeit(args, body)
        if name in ("bash", "sh"):
            exe = shutil.which(name)
            if exe is None:
                raise MagicError("%%%%%s needs '%s' on PATH, and none was found" % (name, name))
            self._run_process([exe, "-c", body], shell=False)
            return None
        raise MagicError("unknown cell magic %%%%%s; supported: %s" % (name, ", ".join("%%" + n for n in _CELL_MAGICS)))

    def _timed(self, fn):
        w0, c0 = time.perf_counter(), time.process_time()
        fn()
        c1, w1 = time.process_time(), time.perf_counter()
        print("CPU time: %s, wall time: %s" % (_fmt_time(c1 - c0), _fmt_time(w1 - w0)))

    def _m_time(self, rest):
        if not rest:
            raise MagicError("%time needs a statement")
        self._register("<%time>", rest)
        self._timed(lambda: self.run_source(rest, "<%time>"))

    def _m_timeit(self, rest, body=None):
        n, r = None, 5
        stmt = rest
        while True:
            m = re.match(r"^-([nr])\s*(\d+)\s*(.*)$", stmt, re.S)
            if not m:
                break
            if m.group(1) == "n":
                n = max(1, int(m.group(2)))
            else:
                r = max(1, int(m.group(2)))
            stmt = m.group(3)
        if body is not None:
            stmt = body
        if not stmt.strip():
            raise MagicError("%timeit needs a statement")
        t = timeit.Timer(stmt, globals=self.g)
        if n is None:
            n, _ = t.autorange()
        best = min(t.repeat(r, n)) / n
        print("%d loop%s, best of %d: %s per loop" % (n, "" if n == 1 else "s", r, _fmt_time(best)))

    def _m_pwd(self, rest):
        return os.getcwd()

    def _m_cd(self, rest):
        target = _unquote(rest) or os.path.expanduser("~")
        os.chdir(os.path.expanduser(target))
        return os.getcwd()

    def _m_ls(self, rest):
        target = _unquote(rest) or "."
        names = []
        with os.scandir(target) as it:
            for e in it:
                names.append(e.name + ("/" if e.is_dir() else ""))
        names.sort()
        print("\n".join(names))

    def _m_env(self, rest):
        rest = rest.strip()
        if not rest:
            print("\n".join("%s=%s" % (k, v) for k, v in sorted(os.environ.items())))
            return None
        m = re.match(r"^([^=\s]+)\s*(?:=|\s)\s*(.*)$", rest)
        if m and (("=" in rest) or m.group(2)):
            os.environ[m.group(1)] = m.group(2)
            return None
        if rest not in os.environ:
            raise KeyError(rest)
        return os.environ[rest]

    def _user_names(self):
        return sorted(k for k in self.g if not k.startswith("_"))

    def _m_who(self, rest):
        names = self._user_names()
        print("  ".join(names) if names else "Interactive namespace is empty.")

    def _m_whos(self, rest):
        names = self._user_names()
        if not names:
            print("Interactive namespace is empty.")
            return
        rows = []
        for k in names:
            v = self.g[k]
            try:
                info = repr(v)
            except Exception:
                info = "<repr failed>"
            info = info.replace("\n", " ")
            rows.append((k, type(v).__name__, info if len(info) <= 60 else info[:57] + "..."))
        w0 = max(8, max(len(r[0]) for r in rows))
        w1 = max(4, max(len(r[1]) for r in rows))
        print("%-*s  %-*s  %s" % (w0, "Variable", w1, "Type", "Data/Info"))
        print("-" * (w0 + w1 + 14))
        for r in rows:
            print("%-*s  %-*s  %s" % (w0, r[0], w1, r[1], r[2]))

    def _m_reset(self, rest):
        flags = rest.split()
        if any(f not in ("-f", "-s") for f in flags):
            raise MagicError("%reset accepts -f (no prompt, always implied)")
        self._reinit_globals()

    def _m_matplotlib(self, rest):
        arg = rest.strip()
        if arg not in ("", "inline", "agg"):
            raise MagicError("%%matplotlib supports 'inline' and 'agg' only: figures are always rendered with the Agg backend")
        os.environ["MPLBACKEND"] = "agg"
        mpl = sys.modules.get("matplotlib")
        if mpl is not None:
            mpl.use("agg")

    def _within_roots(self, path):
        real = os.path.normcase(os.path.realpath(path))
        for root in self.roots:
            r = os.path.normcase(os.path.realpath(root))
            try:
                if os.path.commonpath([real, r]) == r:
                    return True
            except ValueError:
                continue
        return False

    def _read_source(self, path, limit=4 * 1024 * 1024):
        with open(path, "rb") as f:
            raw = f.read(limit + 1)
        if len(raw) > limit:
            raise MagicError("file is larger than %d MiB" % (limit // (1024 * 1024)))
        try:
            return raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            raise MagicError("file is not valid UTF-8")

    def _m_load(self, rest):
        arg = _unquote(rest)
        if not arg:
            raise MagicError("%load needs a path")
        path = os.path.abspath(os.path.join(os.getcwd(), os.path.expanduser(arg)))
        if not self._within_roots(path):
            raise MagicError("%load only reads files inside the workspace folders")
        if not os.path.isfile(path):
            raise MagicError("%load: not a file")
        src = self._read_source(path)
        self._register(path, src)
        self.run_source(src, path, echo=False)

    def _m_run(self, rest):
        argv = _split_args(rest)
        if not argv:
            raise MagicError("%run needs a script path")
        path = os.path.abspath(argv[0])
        if not os.path.isfile(path):
            raise MagicError("%run: not a file")
        src = self._read_source(path)
        self._register(path, src)
        code = compile(src, path, "exec", dont_inherit=True)
        ns = {"__name__": "__main__", "__file__": path, "__builtins__": builtins}
        old_argv, old_path = sys.argv, list(sys.path)
        sys.argv = [path] + argv[1:]
        sys.path.insert(0, os.path.dirname(path))
        try:
            exec(code, ns)
        except SystemExit as e:
            if e.code not in (None, 0):
                sys.stderr.write("script exited with status %s\n" % (e.code,))
        finally:
            sys.argv, sys.path[:] = old_argv, old_path
        for k, v in ns.items():
            if not (k.startswith("__") and k.endswith("__")):
                self.g[k] = v

    # ---- processes -----------------------------------------------------------------------------------------------
    def _kill_tree(self, p):
        try:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
            else:
                os.killpg(p.pid, signal.SIGKILL)
        except Exception:
            try:
                p.kill()
            except Exception:
                pass

    def _run_process(self, argv, shell, env=None, on_line=None):
        """Runs a child with stdin closed, relays its output through this cell's streams, kills its tree when interrupted."""
        kw = {}
        if os.name != "nt":
            kw["start_new_session"] = True
        else:
            kw["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        p = subprocess.Popen(argv, shell=shell, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, **kw)

        def pump(pipe, stream):
            dec = codecs.getincrementaldecoder("utf-8")("replace")
            fd = pipe.fileno()
            while True:
                data = os.read(fd, 65536)
                text = dec.decode(data, final=not data)
                if text:
                    if on_line is not None:
                        on_line(text)
                    else:
                        stream.write(text)
                if not data:
                    return

        threads = [threading.Thread(target=pump, args=(p.stdout, sys.stdout), daemon=True), threading.Thread(target=pump, args=(p.stderr, sys.stderr if on_line is None else sys.stdout), daemon=True)]
        for t in threads:
            t.start()
        try:
            while p.poll() is None:
                try:
                    p.wait(timeout=0.1)
                except subprocess.TimeoutExpired:
                    pass
            for t in threads:
                t.join()
        except BaseException:
            self._kill_tree(p)
            raise
        finally:
            for pipe in (p.stdout, p.stderr):
                try:
                    pipe.close()
                except Exception:
                    pass
        return p.returncode

    def _shell(self, cmd):
        if not cmd:
            raise MagicError("!cmd needs a command")
        code = self._run_process(cmd, shell=True)
        if code:
            sys.stderr.write("[exit status %d]\n" % code)

    def _m_pip(self, rest):
        args = _split_args(rest)
        mode = "managed"
        clean = []
        i = 0
        while i < len(args):
            a = args[i]
            if a == "--env" or a.startswith("--env="):
                val = a.split("=", 1)[1] if "=" in a else (args[i + 1] if i + 1 < len(args) else "")
                i += 1 if "=" in a else 2
                if val not in ("project", "managed"):
                    raise MagicError("%pip --env takes 'managed' (default) or 'project'")
                mode = val
                continue
            clean.append(a)
            i += 1
        if not clean:
            raise MagicError("%pip needs a pip command (install, uninstall, list, show, freeze, check)")
        cmd, rest_args = clean[0], clean[1:]
        if cmd not in ("install", "uninstall", "list", "show", "freeze", "check"):
            raise MagicError("%%pip %s is not supported (install, uninstall, list, show, freeze, check are)" % cmd)
        banned = ("--user", "--target", "-t", "--prefix", "--root", "--home", "--python", "--break-system-packages", "--global", "--require-virtualenv", "--no-require-virtualenv")
        for a in rest_args:
            flag = a.split("=", 1)[0]
            if flag in banned:
                raise MagicError("%%pip refuses %s: packages go to the managed folder, or the project environment with --env project" % flag)
        extra = []
        if mode == "managed":
            if not self.site_dir:
                raise MagicError("%pip has no managed package folder in this kernel")
            os.makedirs(self.site_dir, exist_ok=True)
            if cmd == "install":
                extra = ["--target", self.site_dir]
            elif cmd in ("list", "freeze"):
                extra = ["--path", self.site_dir]
            else:
                raise MagicError("%%pip %s works on the project environment only (add --env project)" % cmd)
        else:
            if not self.allow_project_pip:
                raise MagicError("%pip --env project is not allowed by policy")
            if sys.prefix == getattr(sys, "base_prefix", sys.prefix):
                raise MagicError("%pip --env project needs a virtual environment; this interpreter is a shared installation and is never modified")
        env = dict(os.environ)
        for k in ("PIP_TARGET", "PIP_PREFIX", "PIP_ROOT", "PIP_USER", "PIP_BREAK_SYSTEM_PACKAGES", "PIP_REQUIRE_VIRTUALENV"):
            env.pop(k, None)
        env["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
        env["PIP_NO_INPUT"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        lines = []
        count = [0]

        def status(text):
            for line in text.splitlines():
                lines.append(line)
                del lines[:-20]
                count[0] += 1
                if count[0] <= _PIP_STATUS_LINES:
                    self.out.emit("status", op="pip", message=_clip(line, 2000))
                elif count[0] == _PIP_STATUS_LINES + 1:
                    self.out.emit("status", op="pip", message="[pip output continues but is not shown]")

        code = self._run_process([sys.executable, "-m", "pip", cmd] + extra + rest_args, shell=False, env=env, on_line=status)
        importlib.invalidate_caches()
        if code:
            raise RuntimeError("pip %s failed with exit status %d\n%s" % (cmd, code, "\n".join(lines[-20:])))


def _unquote(s):
    s = s.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "\"'":
        return s[1:-1]
    return s


def _helpers(kernel):
    def display(obj):
        """Shows obj as a rich result (tables, images, JSON) instead of printing it."""
        kernel.show(obj)

    def display_markdown(text):
        kernel.emit_display({"type": "markdown", "data": str(text)})

    def display_json(obj):
        text = json.dumps(obj, allow_nan=False, ensure_ascii=False)
        if not _depth_ok(obj, 20):
            raise ValueError("display_json: nested too deeply")
        kernel.emit_display({"type": "json", "data": json.loads(text)})

    def display_image(data, mime="image/png"):
        """Shows image bytes, or a file path, as an image."""
        if isinstance(data, (str, os.PathLike)):
            with open(data, "rb") as f:
                data = f.read()
        kernel.emit_display(kernel.image(bytes(data), mime))

    builtins.display = display
    builtins.display_markdown = display_markdown
    builtins.display_json = display_json
    builtins.display_image = display_image
    builtins.__codemcp_magic__ = kernel.magic
    _install_bridge(kernel)


# ---- capability bridge -------------------------------------------------------------------------------------------
# `tool.<name>(...)`, `read`, `write`, `sh`: thin wrappers that ask the host to run a CodeMCP tool. The gateway decides every call
# like a direct call (the person may be asked, the permission mode applies); calling `eval` from here is refused. Direct `open()`,
# `subprocess` and friends are NOT policy-controlled: this cell is arbitrary Python with the rights of the editor's user.
_TOOL_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")
_MAX_SCHEMA_DEPTH = 16


class ToolError(Exception):
    """A tool call that did not succeed: `.code` is the typed reason (ApprovalDenied, Cancelled, WorkspaceChanged, RateLimited, ...)."""

    def __init__(self, code, message):
        super().__init__("%s: %s" % (code, message))
        self.code = code
        self.message = message


class ToolResult(dict):
    """What a tool returned: `.text`, `.structured`, `.images` ({mime, data}), `.content` (raw blocks), `.artifact_id`, `.truncated`."""

    @property
    def text(self):
        return self.get("text", "")

    @property
    def structured(self):
        return self.get("structured")

    @property
    def images(self):
        return self.get("images", [])

    @property
    def content(self):
        return self.get("content", [])

    @property
    def artifact_id(self):
        return self.get("artifactId")

    @property
    def truncated(self):
        return bool(self.get("truncated"))

    def __str__(self):
        return self.text


def _is_type(t, v):
    if t == "string":
        return isinstance(v, str)
    if t == "boolean":
        return isinstance(v, bool)
    if t == "null":
        return v is None
    if t == "object":
        return isinstance(v, dict)
    if t == "array":
        return isinstance(v, list)
    if isinstance(v, bool):
        return False
    if t == "number":
        return isinstance(v, (int, float))
    if t == "integer":
        return isinstance(v, int) or (isinstance(v, float) and v.is_integer())
    return False


def _json_equal(a, b):
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_json_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_json_equal(a[k], b[k]) for k in a)
    return type(a) is type(b) and a == b


def _schema_check(schema, v, path, depth):
    """The first way `v` violates `schema` (the bounded dialect of eval/schema.ts), or None."""
    if depth > _MAX_SCHEMA_DEPTH:
        return "%s is nested too deeply" % path
    t = schema.get("type")
    if t is not None:
        types = t if isinstance(t, list) else [t]
        if not any(_is_type(x, v) for x in types):
            return "%s must be %s" % (path, " or ".join(types))
    if "enum" in schema and not any(_json_equal(v, e) for e in schema["enum"]):
        return "%s must be one of the listed values" % path
    if "const" in schema and not _json_equal(v, schema["const"]):
        return "%s must be the constant value" % path
    if isinstance(v, str):
        if "minLength" in schema and len(v) < schema["minLength"]:
            return "%s is shorter than %d" % (path, schema["minLength"])
        if "maxLength" in schema and len(v) > schema["maxLength"]:
            return "%s is longer than %d" % (path, schema["maxLength"])
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        if "minimum" in schema and v < schema["minimum"]:
            return "%s is below %s" % (path, schema["minimum"])
        if "maximum" in schema and v > schema["maximum"]:
            return "%s is above %s" % (path, schema["maximum"])
    if isinstance(v, list):
        if "minItems" in schema and len(v) < schema["minItems"]:
            return "%s has fewer than %d items" % (path, schema["minItems"])
        if "maxItems" in schema and len(v) > schema["maxItems"]:
            return "%s has more than %d items" % (path, schema["maxItems"])
        if isinstance(schema.get("items"), dict):
            for i, x in enumerate(v):
                r = _schema_check(schema["items"], x, "%s[%d]" % (path, i), depth + 1)
                if r:
                    return r
    if isinstance(v, dict):
        for name in schema.get("required", []):
            if name not in v:
                return "%s.%s is required" % (path, name)
        props = schema.get("properties", {})
        extra = schema.get("additionalProperties", True)
        for name, x in v.items():
            if name in props:
                r = _schema_check(props[name], x, "%s.%s" % (path, name), depth + 1)
            elif extra is False:
                r = "%s.%s is not allowed" % (path, name)
            elif isinstance(extra, dict):
                r = _schema_check(extra, x, "%s.%s" % (path, name), depth + 1)
            else:
                r = None
            if r:
                return r
    return None


class _Slot:
    """The answer to one request: set by the reader thread, awaited by the cell (blocking or with `await`)."""

    def __init__(self):
        self.event = threading.Event()
        self.frame = None
        self.loop = None
        self.future = None

    def deliver(self, frame):
        self.frame = frame
        self.event.set()
        loop, fut = self.loop, self.future
        if loop is not None and fut is not None:
            try:
                loop.call_soon_threadsafe(_resolve_future, fut, frame)
            except RuntimeError:
                pass


def _resolve_future(fut, frame):
    if not fut.done():
        fut.set_result(frame)


class _Done:
    """An already known value that can be awaited like a call in flight."""

    def __init__(self, value):
        self.value = value

    def result(self):
        return self.value

    def __await__(self):
        return _gen_return(self.value)


def _gen_return(value):
    return value
    yield  # makes this a generator, so `await _Done(...)` completes immediately with the value


class _Bridge:
    def __init__(self, kernel):
        self.kernel = kernel
        self.lock = threading.Lock()
        self.pending = {}
        self.seq = 0
        self.enabled = False
        self.max_calls = 200
        self.max_args = 262144
        self.max_depth = 20
        self.max_result = 262144
        self.calls = 0
        self.defined = {}

    def configure(self, info):
        if isinstance(info, dict) and info.get("enabled") is True:
            self.enabled = True
            self.max_calls = int(info.get("maxCallsPerCell", self.max_calls))
            self.max_args = int(info.get("maxArgsBytes", self.max_args))
            self.max_depth = int(info.get("maxArgsDepth", self.max_depth))
            self.max_result = int(info.get("maxResultBytes", self.max_result))

    def begin_cell(self):
        self.calls = 0

    def end_cell(self):
        """The cell is over: whatever it still waits for is answered `Cancelled` so no thread of it stays blocked."""
        with self.lock:
            slots = list(self.pending.values())
            self.pending.clear()
        for slot in slots:
            slot.deliver({"ok": False, "error": {"code": "Cancelled", "message": "the cell ended"}})

    def reset(self):
        self.defined.clear()
        self.end_cell()

    def deliver(self, rid, frame):
        with self.lock:
            slot = self.pending.get(rid)
        if slot is not None:
            slot.deliver(frame)

    def drop(self, rid):
        with self.lock:
            self.pending.pop(rid, None)

    def request(self, kind, **body):
        if not self.enabled:
            raise ToolError("UnsupportedCapability", "calling CodeMCP tools from eval cells is not available in this host")
        try:
            text = json.dumps(body, allow_nan=False, ensure_ascii=False)
        except (TypeError, ValueError):
            raise ToolError("InvalidRequest", "tool arguments must be plain JSON (no NaN, no objects)")
        if len(text.encode("utf-8")) > self.max_args:
            raise ToolError("PayloadTooLarge", "the tool arguments are larger than %d bytes" % self.max_args)
        if not _depth_ok(body, self.max_depth):
            raise ToolError("InvalidRequest", "the tool arguments nest deeper than %d levels" % (self.max_depth - 1))
        if kind == "call":
            self.calls += 1
            if self.calls > self.max_calls:
                raise ToolError("RateLimited", "a cell may make at most %d tool calls" % self.max_calls)
        with self.lock:
            self.seq += 1
            rid = "t%d" % self.seq
            slot = _Slot()
            self.pending[rid] = slot
        try:
            self.kernel.out.emit("tool_request", rid=rid, kind=kind, **json.loads(text))
        except _FrameTooLarge:
            self.drop(rid)
            raise ToolError("PayloadTooLarge", "the request is larger than the control channel accepts")
        except BaseException:
            self.drop(rid)
            raise
        return rid, slot

    def finish(self, rid, slot):
        self.drop(rid)
        f = slot.frame or {}
        if f.get("ok") is True:
            return f.get("result")
        e = f.get("error") if isinstance(f.get("error"), dict) else {}
        raise ToolError(str(e.get("code", "Internal"))[:64], str(e.get("message", "the tool call failed"))[:2000])

    def wait(self, rid, slot):
        try:
            while not slot.event.wait(0.1):
                pass
        except BaseException:
            self.drop(rid)
            raise
        return self.finish(rid, slot)


class _Pending:
    """A tool call in flight: `await` it, or call `.result()` to block until it answers."""

    def __init__(self, bridge, rid, slot, shape):
        self.bridge, self.rid, self.slot, self.shape = bridge, rid, slot, shape

    def result(self):
        return self.shape(self.bridge.wait(self.rid, self.slot))

    def __await__(self):
        return self._await().__await__()

    async def _await(self):
        loop = asyncio.get_running_loop()
        fut = loop.create_future()
        slot = self.slot
        slot.loop, slot.future = loop, fut
        if slot.event.is_set():
            _resolve_future(fut, slot.frame)
        try:
            await fut
        except BaseException:
            self.bridge.drop(self.rid)
            raise
        return self.shape(self.bridge.finish(self.rid, slot))


def _args_of(args, kwargs):
    if args:
        if len(args) != 1 or kwargs or not isinstance(args[0], dict):
            raise TypeError("pass one dict of arguments, or keyword arguments")
        return dict(args[0])
    return dict(kwargs)


def _result_of(r):
    return ToolResult(r if isinstance(r, dict) else {})


def _make_tool(bridge):
    """The `tool` namespace. Calling it defines a tool of this kernel (see `@tool`); attributes call CodeMCP tools."""

    def start(name, args):
        if not isinstance(name, str) or not _TOOL_NAME.match(name):
            raise ToolError("InvalidRequest", "a tool name is letters, digits and underscores, up to 64, starting with a letter")
        d = bridge.defined.get(name)
        if d is not None:
            if time.monotonic() > d[2]:
                del bridge.defined[name]
                raise ToolError("Expired", "the kernel-defined tool %s expired" % name)
            problem = _schema_check(d[1], args, "arguments", 0)
            if problem:
                raise ToolError("InvalidArguments", problem)
            out = d[0](**args)
            return out if inspect.isawaitable(out) else _Done(out)
        rid, slot = bridge.request("call", tool=name, args=args)
        return _Pending(bridge, rid, slot, _result_of)

    class _Named:
        def __init__(self, name):
            self._name = name

        def __call__(self, *args, **kwargs):
            return start(self._name, _args_of(args, kwargs))

        def __repr__(self):
            return "<tool %s>" % self._name

    class Tool:
        __slots__ = ()

        def __getattr__(self, name):
            if name.startswith("_") or not _TOOL_NAME.match(name):
                raise AttributeError(name)
            return _Named(name)

        def __setattr__(self, name, value):
            raise AttributeError("tool is read-only; define a tool with @tool(name=..., parameters={...})")

        def __dir__(self):
            return ["call", "defined", "help", "list", "remove"] + sorted(bridge.defined)

        def __repr__(self):
            return "<CodeMCP tools: tool.list(), tool.help(), await tool.read_file(path=...)>"

        def call(self, name, args=None):
            """Calls the tool `name` with a dict of arguments (any name, including ones that are not valid attributes)."""
            return start(name, dict(args or {}))

        def list(self):
            """The tools this cell may call: dicts with name, category, description (and kernel=True for ones defined here)."""
            rid, slot = bridge.request("list")
            r = bridge.wait(rid, slot)
            return [{"name": t["name"], "category": t.get("category", ""), "description": t.get("description", ""), **({"kernel": True} if t.get("kernel") else {})} for t in (r or {}).get("tools", [])]

        def help(self, name=None):
            """Text about the tools that can be called now (generated from the advertised tools), or about one of them."""
            rid, slot = bridge.request("list")
            tools = (bridge.wait(rid, slot) or {}).get("tools", [])
            if name is not None:
                tools = [t for t in tools if t.get("name") == name]
                if not tools:
                    raise ToolError("InvalidRequest", "no such tool: %s" % name)
            lines = []
            for t in tools:
                first = (t.get("description") or "").strip().split("\n")[0][:160]
                lines.append("%s (%s): %s" % (t["name"], t.get("category", ""), first))
                if name is not None:
                    schema = t.get("inputSchema") or {}
                    need = set(schema.get("required", []))
                    for pname, p in (schema.get("properties") or {}).items():
                        lines.append("    %s%s: %s%s" % (pname, " (required)" if pname in need else "", p.get("type", "any") if isinstance(p, dict) else "any", " - " + p["description"] if isinstance(p, dict) and p.get("description") else ""))
            return "\n".join(lines) if lines else "No tools are available."

        def defined(self):
            """Names of the tools defined in this kernel that have not expired."""
            now = time.monotonic()
            return sorted(n for n, d in bridge.defined.items() if now <= d[2])

        def remove(self, name):
            """Removes a tool defined in this kernel."""
            rid, slot = bridge.request("unregister", name=str(name))
            bridge.wait(rid, slot)
            bridge.defined.pop(name, None)

        def __call__(self, fn=None, *, name=None, description=None, parameters=None, ttl_ms=None):
            """Defines a tool of this kernel: `@tool(name="add", parameters={"type": "object", "properties": {...}})`.

            The function is called with the validated arguments as keyword arguments (sync or async). The tool is visible only in
            this kernel's `tool` namespace, ends with `tool.remove`, a reset or the kernel, and never becomes an MCP tool."""

            def register(f):
                tool_name = name or getattr(f, "__name__", "")
                spec = {"name": tool_name, "description": description if description is not None else (inspect.getdoc(f) or "")[:500], "parameters": parameters if parameters is not None else {"type": "object", "properties": {}}}
                if ttl_ms is not None:
                    spec["ttlMs"] = ttl_ms
                if not callable(f):
                    raise TypeError("a tool needs a function")
                rid, slot = bridge.request("register", spec=spec)
                r = bridge.wait(rid, slot) or {}
                ttl = max(0.0, (float(r.get("expiresAt", 0)) - time.time() * 1000.0) / 1000.0)
                bridge.defined[tool_name] = (f, spec["parameters"], time.monotonic() + ttl)
                return f

            if fn is not None and callable(fn):
                return register(fn)
            return register

    return Tool()


def _install_bridge(kernel):
    bridge = _Bridge(kernel)
    kernel.bridge = bridge
    tool = _make_tool(bridge)

    def read(path, **options):
        """Reads a workspace file through the `read_file` tool and returns its text."""
        return tool.call("read_file", {"path": path, **options}).result().text

    def write(path, content, **options):
        """Writes a workspace file through the `write_file` tool (it needs the person's approval like a direct call)."""
        return tool.call("write_file", {"path": path, "content": content, **options}).result()

    def sh(command, **options):
        """Runs a command through the `run_command` tool (approved like a direct call) and returns the tool's result."""
        return tool.call("run_command", {"command": command, **options}).result()

    def log(message, data=None):
        body = {"op": "log", "message": str(message)[:2000]}
        if data is not None:
            try:
                body["data"] = json.loads(json.dumps(data, default=str, allow_nan=False))
            except (TypeError, ValueError):
                body["data"] = repr(data)[:2000]
        kernel.out.emit("status", **body)

    def phase(title):
        kernel.out.emit("status", op="phase", message=str(title)[:500])

    def runtime():
        """Facts about this kernel: runtime, version, working directory and what the capability bridge allows."""
        return {
            "runtime": "python", "language": "py", "version": ".".join(str(x) for x in sys.version_info[:3]), "implementation": sys.implementation.name,
            "platform": sys.platform, "cwd": os.getcwd(),
            "bridge": {"enabled": bridge.enabled, "maxCallsPerCell": bridge.max_calls, "maxResultBytes": bridge.max_result},
            "tools": sorted(bridge.defined),
        }

    builtins.tool = tool
    builtins.ToolError = ToolError
    builtins.read = read
    builtins.write = write
    builtins.sh = sh
    builtins.log = log
    builtins.phase = phase
    builtins.runtime = runtime
    builtins.output = builtins.display


# ---- host commands -----------------------------------------------------------------------------------------------------
class _Reader:
    def __init__(self, fd, ctl, kernel, commands):
        self.fd, self.ctl, self.kernel, self.commands = fd, ctl, kernel, commands
        self.buf = bytearray()
        self.last = 0
        self.limit = 65536

    def read_frame(self):
        while True:
            nl = self.buf.find(b"\n")
            if nl >= 0:
                line = bytes(self.buf[:nl])
                del self.buf[: nl + 1]
                if line.strip():
                    return self.parse(line)
                continue
            if len(self.buf) > self.limit:
                _die(3)
            try:
                data = os.read(self.fd, 65536)
            except OSError:
                _die(0)
            if not data:
                _die(0)  # the host closed the channel
            self.buf += data

    def parse(self, line):
        try:
            f = json.loads(line.decode("utf-8"))
        except ValueError:
            _die(3)
        if not isinstance(f, dict) or f.get("v") != FRAME_VERSION:
            _die(3)
        q = f.get("q")
        if not isinstance(q, int) or q != self.last + 1:
            _die(3)
        if self.ctl.nonce:
            if f.get("n") != self.ctl.nonce:
                _die(3)
        self.last = q
        return f

    def loop(self):
        k = self.kernel
        while True:
            f = self.read_frame()
            t = f.get("t")
            if t == "execute":
                if not isinstance(f.get("id"), str) or not isinstance(f.get("code"), str):
                    _die(3)
                self.commands.put(f)
            elif t == "reset":
                self.commands.put(f)
            elif t == "tool_reply":
                rid = f.get("rid")
                if isinstance(rid, str) and k.bridge is not None:
                    k.bridge.deliver(rid, f)
            elif t == "interrupt":
                if k.running and k.cell_id == f.get("id"):
                    k.interrupt_requested = True
                    try:
                        if hasattr(signal, "pthread_kill"):
                            signal.pthread_kill(k.main_ident, signal.SIGINT)
                        else:
                            # Windows: raising the signal in-process also wakes a blocked time.sleep(), which interrupt_main() does not.
                            signal.raise_signal(signal.SIGINT)
                    except Exception:
                        pass
            elif t == "shutdown":
                _die(0)
            else:
                _die(3)


def _features():
    out = {}
    for name in ("numpy", "pandas", "polars", "matplotlib", "PIL"):
        try:
            out[name] = importlib.util.find_spec(name) is not None
        except Exception:
            out[name] = False
    return out


def main():
    try:
        in_fd = os.dup(3)
        out_fd = os.dup(4)
        os.close(3)
        os.close(4)
    except OSError:
        sys.stderr.write("runner: control channel (descriptors 3 and 4) is missing\n")
        sys.exit(2)
    ctl = _Control(out_fd)
    out = _Output(ctl)
    kernel = _Kernel(ctl, out)
    commands = queue.Queue()
    reader = _Reader(in_fd, ctl, kernel, commands)

    hello = reader.read_frame()
    if hello.get("t") != "hello" or not isinstance(hello.get("n"), str) or len(hello["n"]) < 16:
        _die(3)
    ctl.nonce = hello["n"]
    ctl.max_frame = int(hello.get("maxFrame", 1048576))
    reader.limit = int(hello.get("hostMaxFrame", 16 * 1024 * 1024))
    out.chunk = max(256, min(16384, (ctl.max_frame - 1024) // 6))
    kernel.roots = [r for r in hello.get("roots", []) if isinstance(r, str)]
    kernel.site_dir = hello.get("siteDir") if isinstance(hello.get("siteDir"), str) else None
    kernel.allow_project_pip = bool(hello.get("allowProjectPip", False))
    cwd = hello.get("cwd")
    if isinstance(cwd, str):
        os.chdir(cwd)
        kernel.initial_cwd = os.getcwd()

    sys.argv = [""]
    sys.path[0] = ""  # the runner's own folder must not be importable; '' follows the working directory like a REPL
    if kernel.site_dir:
        sys.path.insert(1, kernel.site_dir)
        site.addsitedir(kernel.site_dir)
        old = os.environ.get("PYTHONPATH")
        os.environ["PYTHONPATH"] = kernel.site_dir + (os.pathsep + old if old else "")
    os.environ.setdefault("MPLBACKEND", "agg")
    kernel.initial_env = dict(os.environ)

    sys.stdin = _NullIn()
    sys.stdout = _Stream(out, "stdout", 1)
    sys.stderr = _Stream(out, "stderr", 2)

    def on_sigint(signum, frame):
        if kernel.running:
            raise KeyboardInterrupt()

    signal.signal(signal.SIGINT, on_sigint)
    _helpers(kernel)
    kernel.bridge.configure(hello.get("bridge"))
    kernel._new_loop()

    def flusher():
        while True:
            time.sleep(0.05)
            try:
                out.flush()
            except Exception:
                pass

    threading.Thread(target=flusher, daemon=True).start()
    threading.Thread(target=reader.loop, daemon=True).start()
    ctl.send("ready", pid=os.getpid(), python=".".join(str(x) for x in sys.version_info[:3]), implementation=sys.implementation.name, platform=sys.platform, venv=sys.prefix != getattr(sys, "base_prefix", sys.prefix), features=_features())

    while True:
        try:
            f = commands.get()
            if f["t"] == "reset":
                kernel.reset()
                ctl.send("done", id=f.get("id"), state="completed", dropped=0, marker="")
                continue
            budget = f.get("maxOutputBytes")
            kernel.execute(f["id"], f["code"], f.get("title"), f.get("cwd"), budget if isinstance(budget, int) else None)
        except KeyboardInterrupt:
            # An interrupt that landed between cells, or while a cell was being wrapped up.
            if kernel.cell_id is not None and not kernel.done_sent:
                kernel.finish(kernel.cell_id, "interrupted" if kernel.interrupt_requested else "failed", None, None)


if __name__ == "__main__":
    main()
