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
