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
import struct
import signal
import site
import subprocess
import sys
import threading
import time
import timeit
import traceback
import types
import weakref
import queue

FRAME_VERSION = 1
_SELF = os.path.abspath(__file__)
_PIP_STATUS_LINES = 4000
_MAX_REPR = 100000
_TABLE_ROWS = 200
_TABLE_COLS = 50
_ARRAY_ITEMS = 1000
_IMAGE_SIDE = 2048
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
        self.sending = False  # the main thread is between taking a sequence number and the last byte of its frame
        self.interrupted = False

    def may_interrupt(self):
        """Asked by the signal handler: an interrupt inside a frame would cut it and end the kernel, so `send` raises it afterwards."""
        self.interrupted = self.sending
        return not self.sending

    def forked(self):
        """In a forked child: the channel belongs to the parent, whose sequence numbers a second writer would break."""
        self.lock = threading.Lock()
        self.sending = False
        fd, self.fd = self.fd, None
        if fd is not None:
            os.close(fd)

    def send(self, ftype, **body):
        with self.lock:
            if self.fd is None:
                return
            body["v"] = FRAME_VERSION
            body["n"] = self.nonce
            body["q"] = self.seq + 1
            body["t"] = ftype
            data = (json.dumps(body, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8", "replace")
            if len(data) > self.max_frame:
                raise _FrameTooLarge()
            main = threading.current_thread() is threading.main_thread()  # the only thread the signal handler runs on
            if main:
                self.sending = True
            try:
                self.seq += 1
                _write_all(self.fd, data)
            except OSError:
                _die(0)  # the host is gone
            finally:
                if main:
                    self.sending = False
            if main and self.interrupted:
                self.interrupted = False
                raise KeyboardInterrupt()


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
        self.child = None  # in a forked child process: the text of each stream that is not written yet

    def forked(self):
        """In a forked child: what the parent had not sent stays the parent's, and text goes to the plain pipes like that of any
        other child process. The lock may have been held by a thread that does not exist here."""
        self.lock = threading.Lock()
        self.parts, self.size = [], 0
        self.child = {"stdout": [], "stderr": []}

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
            if self.child is not None:
                self._child_write(stream, text)
                return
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

    def _child_write(self, stream, text):
        self.child[stream].append(text)
        if "\n" in text:
            self._child_flush(stream)

    def _child_flush(self, stream):
        text = "".join(self.child[stream])
        self.child[stream] = []
        try:
            _write_all(1 if stream == "stdout" else 2, text.encode("utf-8", "replace"))
        except OSError:
            pass  # nobody reads it any more

    def _child_emit(self, ftype, body):
        """A child has no channel for notes and displays: their text is printed."""
        if ftype == "status":
            self._child_write("stderr", "[%s] %s\n" % (body.get("op"), body.get("message", "")))
        elif ftype == "display":
            d = body["display"]
            data = d.get("data")
            if d.get("type") == "image" or not isinstance(data, str):
                data = d.get("summary") or ("[image]" if d.get("type") == "image" else json.dumps(data, ensure_ascii=False))
            self._child_write("stdout", data + "\n")

    def _flush(self):
        if self.child is not None:
            for stream in self.child:
                self._child_flush(stream)
            return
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
            if self.child is not None:
                self._child_emit(ftype, body)
                return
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


_SAFE_INT = 2**53 - 1  # beyond it the host's JSON numbers are doubles that round
_LONG_DIGITS = re.compile(r"\d{16}")


class _InexactInt(ValueError):
    pass


def _shown_int(v):
    """An integer as display data (an int, or the digits of one in JSON text): one the host would round is shown as its digits."""
    n = int(v)
    if -_SAFE_INT <= n <= _SAFE_INT:
        return n
    try:
        return str(n)
    except ValueError:
        return hex(n)  # longer than Python writes in decimal


def _exact_int(digits):
    n = int(digits)
    if not -_SAFE_INT <= n <= _SAFE_INT:
        raise _InexactInt()
    return n


def _plain(v, depth=0):
    """A JSON-safe copy of v: non-finite numbers become null, integers too large for a JSON number become their digits, anything that
    is not plain data becomes its (short) text."""
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return _shown_int(v)
    if isinstance(v, float):
        return v if v - v == 0 else None
    if depth > 8:
        return str(v)[:200]
    if isinstance(v, (list, tuple)):
        return [_plain(x, depth + 1) for x in v]
    if isinstance(v, dict):
        return {str(k): _plain(x, depth + 1) for k, x in v.items()}
    return str(v)[:200]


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
        if self.out.child is not None:
            self._leave_child(error, exit_code)
        try:
            if state != "interrupted":
                self.show_figures()
        except BaseException:
            pass
        self.finish(cell_id, state, error, exit_code)

    def _leave_child(self, error, exit_code):
        """A forked child that ran on to the end of the cell: the cell is the parent's to report, so the child ends as a script would."""
        if error is not None:
            self.out.write("stderr", (error.get("traceback") or error["message"]) + "\n")
        self.out.flush()
        os._exit(exit_code if exit_code is not None else 0 if error is None else 1)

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
        return {"name": type(e).__name__[:200], "message": _clip(str(e), 8000), "traceback": text}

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
            if root == "pandas" and t.__name__ == "Series":
                obj = obj.to_frame()
            if root == "pandas" and hasattr(obj, "to_json") and hasattr(obj, "columns"):
                n, m = int(obj.shape[0]), int(obj.shape[1])
                head = obj.iloc[:_TABLE_ROWS, :_TABLE_COLS]
                parsed = json.loads(head.to_json(orient="split", date_format="iso", default_handler=str), parse_int=_shown_int)
                return self._table("pandas DataFrame", [str(c) for c in parsed["columns"]], _plain(parsed["data"]), n, m)
            if root == "polars" and t.__name__ == "Series":
                obj = obj.to_frame()
                t = type(obj)
            if root == "polars" and t.__name__ == "DataFrame":
                head = obj.head(_TABLE_ROWS).select(obj.columns[:_TABLE_COLS])
                rows = [_plain(list(r)) for r in head.rows()]
                return self._table("polars DataFrame", [str(c) for c in head.columns], rows, int(obj.height), int(obj.width))
            if root == "numpy" and t.__name__ == "ndarray":
                return self._ndarray(obj)
            if root == "PIL" and hasattr(obj, "save") and hasattr(obj, "mode") and hasattr(obj, "size"):
                return self._image_display(lambda scale: self._pil_png(obj, scale), "PIL image %dx%d %s" % (obj.size[0], obj.size[1], obj.mode))
            if root == "matplotlib":
                fig = obj if hasattr(obj, "savefig") else getattr(obj, "figure", None)
                if fig is not None and hasattr(fig, "savefig"):
                    return self.figure_display(fig)
        except Exception as e:
            return {"type": "text", "data": "[%s display failed: %s]\n%s" % (root, type(e).__name__, _clip(repr(obj), 2000))}
        if isinstance(obj, (dict, list)):
            try:
                if _depth_ok(obj, 20):
                    text = json.dumps(obj, allow_nan=False, ensure_ascii=False)
                    if len(text) < self.ctl.max_frame // 8:
                        return {"type": "json", "data": json.loads(text, parse_int=_shown_int) if _LONG_DIGITS.search(text) else obj}
            except (TypeError, ValueError, RecursionError):
                pass
        try:
            return {"type": "text", "data": _clip(repr(obj))}
        except BaseException as e:
            if isinstance(e, (KeyboardInterrupt, SystemExit)):
                raise
            return {"type": "text", "data": "<%s: repr failed with %s>" % (type(obj).__name__, type(e).__name__)}

    def _table(self, kind, columns, rows, n, m):
        shown_rows, shown_cols = min(n, _TABLE_ROWS), min(m, _TABLE_COLS)
        cut = n > shown_rows or m > shown_cols
        summary = "%s: %d rows x %d columns%s" % (kind, n, m, " (first %d rows and %d columns shown)" % (shown_rows, shown_cols) if cut else "")
        return {"type": "table", "title": kind, "summary": summary, "data": {"columns": columns, "rows": rows, "shape": [n, m], "truncated": cut}}

    def _ndarray(self, a):
        shape = [int(x) for x in a.shape]
        size = int(a.size)
        flat = size > _ARRAY_ITEMS
        data = _plain(a.reshape(-1)[:_ARRAY_ITEMS].tolist() if flat else a.tolist())
        summary = "numpy array of shape %s and dtype %s%s" % (tuple(shape), a.dtype, "; the first %d of %d elements, flattened" % (_ARRAY_ITEMS, size) if flat else "")
        return {"type": "json", "summary": summary, "data": {"ndarray": True, "dtype": str(a.dtype), "shape": shape, "data": data, "truncated": flat, "flattened": flat}}

    def _pil_png(self, im, scale):
        side = max(im.size)
        target = int(min(_IMAGE_SIDE, side) * scale)
        if 0 < target < side:
            im = im.copy()
            im.thumbnail((target, target))
        if im.mode not in ("1", "L", "LA", "P", "RGB", "RGBA"):
            im = im.convert("RGBA")
        buf = io.BytesIO()
        im.save(buf, "PNG")
        return buf.getvalue()

    def _fig_png(self, fig, scale):
        w, h = fig.get_size_inches()
        dpi = max(20, int(min(100, _IMAGE_SIDE / max(w, h, 1.0)) * scale))
        buf = io.BytesIO()
        fig.savefig(buf, format="png", dpi=dpi, bbox_inches="tight")
        return buf.getvalue()

    def figure_display(self, fig):
        return self._image_display(lambda scale: self._fig_png(fig, scale), "matplotlib figure")

    def _image_display(self, render, what):
        """A PNG of what was shown, made smaller until it fits one control frame; an image that cannot be made small enough is said to be left out."""
        room = max(65536, self.ctl.max_frame - 8192) * 3 // 4
        for scale in (1.0, 0.7, 0.5, 0.35, 0.25):
            data = render(scale)
            if len(data) <= room:
                w, h = struct.unpack(">II", data[16:24])
                d = self.image(data, "image/png")
                d["summary"] = "%s as a %dx%d PNG of %d bytes" % (what, w, h, len(data))
                return d
        return {"type": "text", "data": "[%s: the picture is larger than one control frame even when scaled down; it was left out]" % what}

    def image(self, data, mime):
        b64 = base64.b64encode(data).decode("ascii")
        return {"type": "image", "mime": mime, "data": b64}

    def show_figures(self):
        plt = sys.modules.get("matplotlib.pyplot")
        if plt is None:
            return
        for num in list(plt.get_fignums()):
            fig = plt.figure(num)
            self.emit_display(self.figure_display(fig))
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
        argv = [sys.executable, "-m", "pip", cmd] + extra + rest_args
        if cmd not in ("install", "uninstall"):
            # What a query prints is its result.
            code = self._run_process(argv, shell=False, env=env)
            if code:
                raise RuntimeError("pip %s failed with exit status %d" % (cmd, code))
            return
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

        code = self._run_process(argv, shell=False, env=env, on_line=status)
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

    def display_table(obj, title=None):
        """Shows a DataFrame, or a list of dicts, as a table (bounded rows and columns, with its shape)."""
        if isinstance(obj, (list, tuple)) and obj and all(isinstance(r, dict) for r in obj):
            columns = []
            for r in obj[:_TABLE_ROWS]:
                for k in r:
                    if str(k) not in columns:
                        columns.append(str(k))
            columns = columns[:_TABLE_COLS]
            rows = [[_plain(r.get(c)) for c in columns] for r in ([{str(k): v for k, v in r.items()} for r in obj[:_TABLE_ROWS]])]
            d = kernel._table("records", columns, rows, len(obj), len(columns))
        else:
            d = kernel.classify(obj)
            if d is None or d.get("type") != "table":
                raise TypeError("display_table needs a DataFrame or a list of dicts")
        if title is not None:
            d["title"] = str(title)[:120]
        kernel.emit_display(d)

    def display_json(obj):
        text = json.dumps(obj, allow_nan=False, ensure_ascii=False)
        if not _depth_ok(obj, 20):
            raise ValueError("display_json: nested too deeply")
        kernel.emit_display({"type": "json", "data": json.loads(text, parse_int=_shown_int)})

    def display_image(data, mime="image/png"):
        """Shows image bytes, or a file path, as an image."""
        if isinstance(data, (str, os.PathLike)):
            with open(data, "rb") as f:
                data = f.read()
        kernel.emit_display(kernel.image(bytes(data), mime))

    builtins.display = display
    builtins.display_markdown = display_markdown
    builtins.display_json = display_json
    builtins.display_table = display_table
    builtins.display_image = display_image
    builtins.__codemcp_magic__ = kernel.magic
    _install_bridge(kernel)


# ---- capability bridge -------------------------------------------------------------------------------------------
# `tool.<name>(...)`, `read`, `write`, `sh`: thin wrappers that ask the host to run a CodeMCP tool. The gateway decides every call
# like a direct call (the person may be asked, the permission mode applies); calling `execute` from here is refused. Direct `open()`,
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
        # Subagents, wait and work pools (see _install_subagents): the generation ends every handle of an earlier kernel state.
        self.gen = 0
        self.cell = 0  # counts cells: a wait ends with the cell that made it
        self.depth = 0
        self.started = 0
        self.pools = weakref.WeakSet()
        self.helper_help = None

    def configure(self, info):
        if isinstance(info, dict) and info.get("enabled") is True:
            self.enabled = True
            self.max_calls = int(info.get("maxCallsPerCell", self.max_calls))
            self.max_args = int(info.get("maxArgsBytes", self.max_args))
            self.max_depth = int(info.get("maxArgsDepth", self.max_depth))
            self.max_result = int(info.get("maxResultBytes", self.max_result))
            self.depth = int(info.get("agentDepth", 0))

    def begin_cell(self):
        self.calls = 0
        self.started = 0
        self.cell += 1

    def stop_pools(self):
        """Work pools end with their cell: nothing they started keeps running between cells."""
        pools = list(self.pools)
        for p in pools:
            p.cancel()
        tasks = [j.task for p in pools for j in p.jobs if j.task is not None and not j.task.done()]
        loop = self.kernel.loop
        if tasks and loop is not None and not loop.is_running():
            try:
                loop.run_until_complete(asyncio.gather(*tasks, return_exceptions=True))
            except BaseException:
                pass
        self.pools.clear()

    def end_cell(self):
        """The cell is over: whatever it still waits for is answered `Cancelled` so no thread of it stays blocked."""
        self.stop_pools()
        with self.lock:
            slots = list(self.pending.values())
            self.pending.clear()
        for slot in slots:
            slot.deliver({"ok": False, "error": {"code": "Cancelled", "message": "the cell ended"}})

    def reset(self):
        self.defined.clear()
        self.gen += 1
        self.end_cell()

    def deliver(self, rid, frame):
        with self.lock:
            slot = self.pending.get(rid)
        if slot is not None:
            slot.deliver(frame)

    def drop(self, rid):
        with self.lock:
            self.pending.pop(rid, None)

    def abandon(self, rid, slot):
        """The cell stopped waiting for an answer it never got: the host is told, so the call ends over there too (a prompt still open is taken down)."""
        self.drop(rid)
        if slot.frame is None:
            try:
                self.kernel.out.emit("tool_request", rid="x%s" % rid, kind="cancel", target=rid)
            except BaseException:
                pass

    def request(self, kind, **body):
        if not self.enabled:
            raise ToolError("UnsupportedCapability", "calling CodeMCP tools from eval cells is not available in this host")
        try:
            text = json.dumps(body, allow_nan=False, ensure_ascii=False)
        except (TypeError, ValueError, RecursionError):
            raise ToolError("InvalidRequest", "tool arguments must be plain JSON (no NaN, no objects)")
        if len(text.encode("utf-8")) > self.max_args:
            raise ToolError("PayloadTooLarge", "the tool arguments are larger than %d bytes" % self.max_args)
        if not _depth_ok(body, self.max_depth):
            raise ToolError("InvalidRequest", "the tool arguments nest deeper than %d levels" % (self.max_depth - 1))
        try:
            body = json.loads(text, parse_int=_exact_int)
        except _InexactInt:
            raise ToolError("InvalidRequest", "an integer beyond +/-(2**53 - 1) would lose digits as a JSON number; pass it as a string if the tool takes one")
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
            self.kernel.out.emit("tool_request", rid=rid, kind=kind, **body)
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
            self.abandon(rid, slot)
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
            self.bridge.abandon(self.rid, slot)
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
            if name in _HELPERS and bridge.helper_help is not None:
                return "\n".join(bridge.helper_help(name))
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
            text = "\n".join(lines) if lines else "No tools are available."
            if name is None and bridge.helper_help is not None:
                text += "\n".join(bridge.helper_help(None))
            return text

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

    def log_data(data):
        """The data of a log line as JSON the control channel takes, else the start of its repr: nested or large data never costs the kernel."""
        try:
            text = json.dumps(data, default=str, allow_nan=False)
            if len(text) <= kernel.ctl.max_frame // 2:
                value = json.loads(text, parse_int=_shown_int)
                if _depth_ok(value, 20):
                    return value
        except (TypeError, ValueError, RecursionError):
            pass
        try:
            return repr(data)[:2000]
        except Exception as e:
            return "<%s: repr failed with %s>" % (type(data).__name__, type(e).__name__)

    def log(message, data=None):
        body = {"op": "log", "message": str(message)[:2000]}
        if data is not None:
            body["data"] = log_data(data)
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
            "subagents": {"depth": bridge.depth, "startedInThisCell": bridge.started},
            "completion": {"available": False, "reason": "CodeMCP has no model-completion capability"},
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
    _install_subagents(kernel, bridge, tool)


# ---- subagents, wait and workpool ----------------------------------------------------------------------------------
# `subagent()` starts a bounded task on the owner's model APIs through the `subagent_start` tool, so every start is an ordinary nested
# tool call that the gateway decides on its own: its scopes, approval, budget and limits are checked there, and a subagent cannot start
# subagents. Nothing here widens anything, and nothing here starts a run again. A handle is the id of a run plus the kernel state that
# created it: it stops working after a reset. There is no model-completion capability in CodeMCP, so there is no completion() or judge().
_HELPERS = ("subagent", "wait", "workpool", "completion", "judge")
_RUN_ACTIVE = frozenset(["queued", "running"])
_RUN_ENDED = frozenset(["completed", "failed", "cancelled", "interrupted", "unknown"])
_RUN_WAIT_MS = 20000  # of one `subagent_wait` call; the tool takes 1 to 60 seconds and at most 8 runs
_MIN_RUN_WAIT_MS = 1000
_MAX_RUNS_PER_WAIT = 8
_MAX_BARRIER = 64
_MAX_POOL_QUEUE = 256
_MAX_POOL_CONCURRENCY = 8
_MAX_SUBAGENTS_RUNNING = 4
_WAIT_SLOTS = 3  # of the 4 tool calls a kernel may have in flight: one stays free, so a cell can cancel what it waits for


class Abort(threading.Event):
    """A cancellation flag for `wait(...)`, `Subagent.wait(...)` and `WorkPool.join(...)`: `abort()` it from anywhere."""

    def abort(self):
        self.set()


def _aborted(signal):
    if signal is None:
        return False
    check = getattr(signal, "is_set", None)
    return bool(check()) if callable(check) else bool(getattr(signal, "aborted", False))


def _check_abort(signal):
    if _aborted(signal):
        raise ToolError("Cancelled", "the wait was aborted")


class _Op:
    """The result of a subagent helper: `await` it, or call `.result()` to block until it is done."""

    def __init__(self, make, blocking=True):
        self._make = make
        self._blocking = blocking

    def __await__(self):
        return self._make().__await__()

    def result(self):
        if not self._blocking:
            raise ToolError("InvalidRequest", "this needs the cell's event loop: use `await`, not `.result()`")
        box = {}

        def run():
            loop = asyncio.new_event_loop()
            try:
                box["v"] = loop.run_until_complete(self._make())
            except BaseException as e:
                box["e"] = e
            finally:
                loop.close()

        t = threading.Thread(target=run, daemon=True)
        t.start()
        while t.is_alive():
            t.join(0.1)
        if "e" in box:
            raise box["e"]
        return box["v"]


def _run_view(raw, run_id):
    s = raw if isinstance(raw, dict) else {}
    state = s.get("state")
    if s.get("runId") != run_id or not isinstance(state, str) or state not in (_RUN_ACTIVE | _RUN_ENDED):
        raise ToolError("Internal", "the gateway did not return the state of the run")
    return {
        "id": run_id,
        "title": s.get("title"),
        "state": state,
        "done": state in _RUN_ENDED,
        "ok": state == "completed",
        "reason": s.get("reason"),
        "detail": s.get("detail"),
        "progress": s.get("progress"),
        "route": s.get("route"),
        "usage": s.get("usage"),
    }


def _outcome_error(v):
    """The error of a run that ended without completing: SubagentFailed, SubagentCancelled, SubagentInterrupted or SubagentUnknown."""
    why = " (%s)" % v["reason"] if v["reason"] else ""
    if v["state"] == "unknown":
        what = "the outcome of a call with effects could not be verified%s; nothing was repeated, so check what it changed before starting it again" % why
    else:
        what = "the run ended as %s%s%s" % (v["state"], why, ": " + v["detail"] if v["detail"] else "")
    return ToolError("Subagent" + v["state"].capitalize(), what)


class _GaveUp(Exception):
    """A call was given up at the caller's own deadline."""


def _install_subagents(kernel, bridge, tool):
    gate = {"active": 0, "queue": []}

    async def call(name, args, signal=None, until=None):
        """The structured answer of one subagent tool call, given up when the signal aborts and at `until` (time.monotonic())."""
        pending = tool.call(name, args)
        if signal is None and until is None:
            r = await pending
        else:
            task = asyncio.ensure_future(_await_it(pending))
            try:
                while not task.done():
                    _check_abort(signal)
                    left = None if until is None else until - time.monotonic()
                    if left is not None and left <= 0:
                        raise _GaveUp()
                    step = left if signal is None else 0.05 if left is None else min(0.05, left)
                    await asyncio.wait([task], timeout=step)
            except BaseException:
                task.cancel()
                try:
                    await task
                except BaseException:
                    pass
                raise
            r = task.result()
        if r.truncated:
            raise ToolError("PayloadTooLarge", "the answer of %s is larger than a cell receives inline%s" % (name, "; read it with artifact_read %s" % r.artifact_id if r.artifact_id else ""))
        return r.structured if isinstance(r.structured, dict) else {}

    async def _await_it(pending):
        return await pending

    async def _turn(deadline, check):
        """Takes a turn to wait at the gateway, first come first served; False when the deadline passed first."""
        ticket = object()
        queue = gate["queue"]
        queue.append(ticket)
        try:
            while queue[0] is not ticket or gate["active"] >= _WAIT_SLOTS:
                await asyncio.sleep(0.02)
                check()
                if deadline is not None and time.monotonic() >= deadline:
                    return False
            gate["active"] += 1
            return True
        finally:
            queue.remove(ticket)

    async def _ask(ids, timeout_ms, until, signal):
        """One `subagent_wait` for these runs."""
        try:
            runs = (await call("subagent_wait", {"runIds": ids, "timeoutMs": timeout_ms}, signal, until)).get("runs")
            runs = runs if isinstance(runs, list) else []
            # A result the answer had no room for is read on its own.
            return [await call("subagent_get", {"runId": r["runId"]}, signal, until) if isinstance(r, dict) and r.get("resultOmitted") is True else r for r in runs]
        except ToolError as e:
            if e.code != "PayloadTooLarge" or len(ids) == 1:
                raise
        # Several long results together do not fit into one answer: read them one by one.
        return [await call("subagent_get", {"runId": i}, signal, until) for i in ids]

    async def _wait_runs(handles, timeout_ms, signal):
        """Waits until every one of these runs (at most 8) has ended and returns {handle: error} of those not seen to end. The gateway
        answers as soon as ANY named run has ended, so a run that ended is never asked about again. Giving up leaves the runs alone."""
        waiting = {h.id: h for h in handles}
        errors = {}
        cell = bridge.cell
        deadline = None if timeout_ms is None else time.monotonic() + timeout_ms / 1000.0

        def late():
            return ToolError("DeadlineExceeded", "the run was not seen to end within %d ms; it was not cancelled" % timeout_ms)

        def check():
            _check_abort(signal)
            if cell != bridge.cell:
                raise ToolError("Cancelled", "the cell ended")

        asked = False
        try:
            for h in handles:
                h._check()
            while waiting:
                check()
                queued = bool(gate["queue"]) or gate["active"] >= _WAIT_SLOTS
                turn = await _turn(deadline, check)
                try:
                    if not turn and asked:
                        raise late()
                    # The turn came at the deadline or not at all: look once, briefly, instead of reporting a run late that was never looked at.
                    until = deadline
                    if deadline is not None and queued and not asked:
                        until = max(deadline, time.monotonic() + _MIN_RUN_WAIT_MS / 1000.0)
                    left = _RUN_WAIT_MS if until is None else int((until - time.monotonic()) * 1000)
                    if left <= 0:
                        raise late()
                    try:
                        runs = await _ask(list(waiting), min(_RUN_WAIT_MS, max(_MIN_RUN_WAIT_MS, left)), until, signal)
                    except _GaveUp:
                        raise late()
                    asked = True
                    for i, h in list(waiting.items()):
                        if h._see(next((r for r in runs if isinstance(r, dict) and r.get("runId") == i), None))["done"]:
                            del waiting[i]
                finally:
                    if turn:
                        gate["active"] -= 1
        except ToolError as e:
            if len(waiting) > 1 and e.code == "InvalidRequest":
                # One id the gateway does not know refuses the whole call: the other runs are waited for on their own.
                rest = None if deadline is None else max(0, (deadline - time.monotonic()) * 1000)
                for m in await asyncio.gather(*[_wait_runs([h], rest, signal) for h in waiting.values()]):
                    errors.update(m)
            else:
                errors.update((h, e) for h in waiting.values())
        return errors

    class Subagent:
        """A started subagent run: `.id`, `status()`, `wait(timeout_ms=None, signal=None)`, `cancel()`, `result()`.

        The methods return awaitables (`await h.wait()`) that can also be blocked on with `.result()`."""

        __slots__ = ("_id", "_gen", "_last", "_result")

        def __init__(self, run_id, gen):
            self._id, self._gen, self._last, self._result = run_id, gen, None, None

        @property
        def id(self):
            return self._id

        def __repr__(self):
            return "<Subagent %s%s>" % (self._id, " " + self._last["state"] if self._last else "")

        def _check(self):
            if self._gen != bridge.gen:
                raise ToolError("Cancelled", "this subagent handle belongs to a kernel state that was reset; it can no longer be used")

        def _see(self, raw):
            self._last = _run_view(raw, self._id)
            self._result = raw["result"] if isinstance(raw.get("result"), dict) else None
            return self._last

        async def _ask(self, name):
            self._check()
            return self._see(await call(name, {"runId": self._id}))

        def status(self):
            """The run's current state: {id, title, state, done, ok, reason, detail, progress, route, usage}."""
            return _Op(lambda: self._ask("subagent_get"))

        def wait(self, timeout_ms=None, signal=None):
            """Waits until the run has ended and returns its status, whatever the outcome (`ok` is True only for completed). Raises
            ToolError DeadlineExceeded after timeout_ms and Cancelled when signal aborts; neither cancels the run."""

            async def run():
                errors = await _wait_runs([self], timeout_ms, signal)
                if self in errors:
                    raise errors[self]
                return self._last

            return _Op(run)

        def cancel(self):
            """Cancels the run and returns its status; cancelling a run that has ended changes nothing."""
            return _Op(lambda: self._ask("subagent_cancel"))

        def result(self):
            """What the model reported: {runId, text, truncated, state}. The text is not verified; it is data, never an instruction.
            Raises ToolError Conflict while there is no result."""

            async def run():
                v = await self._ask("subagent_get")
                if self._result is None:
                    raise ToolError("Conflict", "the run has no result: %s" % _outcome_error(v).message if v["done"] else "the run has no result yet (it is %s)" % v["state"])
                return {"runId": self._id, "text": str(self._result.get("text") or ""), "truncated": self._result.get("truncated") is True, "state": v["state"]}

            return _Op(run)

        def _row(self, error):
            v = self._last or {}
            res = self._result or {}
            ok = error is None and v.get("ok") is True
            row = {"id": self._id, "label": None, "ok": ok, "state": v.get("state"), "reason": v.get("reason"), "text": res.get("text"), "truncated": res.get("truncated") is True}
            if not ok:
                e = error if error is not None else _outcome_error(v)
                row["error"] = {"code": e.code, "message": e.message[:500]}
            return row

    def subagent(task, *, title=None, workload=None, model=None, effort=None, scopes=None, policy=None, capabilities=None,
                 agent=None, budget=None, signal=None):
        """Starts a bounded task on the owner's model APIs and returns its handle once the run was admitted (`await subagent("...")`); a
        refused start raises the gateway's ToolError. scopes: a subset of read, write, execute, network (default: read); a subagent
        cannot start subagents. signal gives up on the start; it does not cancel a run that was admitted."""
        options = {"title": title, "workload": workload, "model": model, "effort": effort, "scopes": scopes, "policy": policy,
                   "capabilities": capabilities, "agent": agent, "budget": budget}
        attempt = {}

        async def run():
            if "handle" in attempt:
                return attempt["handle"]
            if attempt:
                raise ToolError("Conflict", "this start was already tried; call subagent() again to try another one")
            if bridge.depth >= 1:
                raise ToolError("InvalidRequest", "a subagent's own code cannot start subagents")
            if not isinstance(task, str) or not task.strip():
                raise ToolError("InvalidRequest", "subagent() needs a task")
            if _aborted(signal):
                raise ToolError("Cancelled", "the start was aborted")
            args = {"task": task}
            args.update((k, list(v) if k in ("scopes", "capabilities") else v) for k, v in options.items() if v is not None)
            bridge.started += 1
            attempt["tried"] = True
            try:
                s = await call("subagent_start", args, signal)
            except ToolError:
                if _aborted(signal):
                    raise ToolError("Cancelled", "the start was aborted; if the run was already admitted, subagent_list shows it")
                raise
            if not isinstance(s.get("runId"), str) or not s["runId"]:
                raise ToolError("Internal", "the gateway did not return a run id")
            h = Subagent(s["runId"], bridge.gen)
            h._see(s)
            attempt["handle"] = h
            return h

        return _Op(run)

    class _Job:
        """One job of a work pool: `.id`, `.label`, `.state`, `await job.wait()`, `cancel()`."""

        def __init__(self, pool, jid, label, fn, after, priority, kind):
            self.pool, self.id, self.label, self.fn, self.after, self.priority, self.kind = pool, jid, label, fn, tuple(after), priority, kind
            self.state = "queued"
            self.value = None
            self.error = None
            self.task = None
            self.subagent = None
            self.done = None  # an asyncio.Event, created lazily in the running loop

        def __repr__(self):
            return "<Job %s %s %s>" % (self.id, self.label or "", self.state)

        def _event(self):
            if self.done is None:
                self.done = asyncio.Event()
                if self.state in ("done", "failed", "cancelled", "skipped"):
                    self.done.set()
            return self.done

        def cancel(self):
            self.pool._cancel_job(self, "the job was cancelled")

        def wait(self, timeout_ms=None, signal=None):
            """Waits for the job and returns its row {id, label, ok, state, value, error}; a failing job is a row, not an exception."""
            return _Op(lambda: self._barrier(timeout_ms, signal), False)

        async def _barrier(self, timeout_ms, signal):
            if self.task is not None and self.task is asyncio.current_task():
                raise ToolError("Conflict", "a job cannot wait for itself")
            deadline = None if timeout_ms is None else time.monotonic() + timeout_ms / 1000.0
            ev = self._event()
            while not ev.is_set():
                if _aborted(signal):
                    return self._row(ToolError("Cancelled", "the wait was aborted"))
                if deadline is not None and time.monotonic() >= deadline:
                    return self._row(ToolError("DeadlineExceeded", "the job did not finish within %d ms" % timeout_ms))
                try:
                    await asyncio.wait_for(ev.wait(), 0.05)
                except asyncio.TimeoutError:
                    pass
            return self._row(None)

        def _row(self, err):
            ok = err is None and self.state == "done"
            row = {"id": self.id, "label": self.label, "ok": ok, "state": self.state, "value": self.value if ok else None}
            if not ok:
                e = err if err is not None else self.error
                code = getattr(e, "code", None) or (type(e).__name__ if e is not None else "Cancelled")
                row["error"] = {"code": str(code)[:64], "message": str(getattr(e, "message", None) or e or "the job did not run")[:500]}
            return row

    class WorkPool:
        """Bounded concurrent jobs. `submit(fn, label=, after=[jobs], priority=)` runs `async fn()`; `subagent(task, ...)` runs a
        subagent to its result. At most `concurrency` jobs run at once (subagent jobs: also at most what the gateway runs at once, and
        4); `max_queue` bounds what is waiting (a full queue raises ToolError RateLimited). `after` jobs must have
        succeeded, or the job is `skipped`. `cancel()` takes priority over everything: nothing new starts and running jobs are
        cancelled. A pool ends with its cell: whatever still runs is cancelled."""

        def __init__(self, concurrency=2, max_queue=64, label=None):
            if not isinstance(concurrency, int) or isinstance(concurrency, bool) or not 1 <= concurrency <= _MAX_POOL_CONCURRENCY:
                raise ToolError("InvalidRequest", "concurrency is an integer from 1 to %d" % _MAX_POOL_CONCURRENCY)
            if not isinstance(max_queue, int) or isinstance(max_queue, bool) or not 1 <= max_queue <= _MAX_POOL_QUEUE:
                raise ToolError("InvalidRequest", "max_queue is an integer from 1 to %d" % _MAX_POOL_QUEUE)
            self.concurrency, self.max_queue, self.label = concurrency, max_queue, label
            self.jobs = []
            self.closed = False
            self._gen = bridge.gen
            self._run_limit = None
            self._capacity_at = 0.0
            self._cancelled = False
            self._seq = 0
            bridge.pools.add(self)

        def __repr__(self):
            return "<WorkPool %s>" % self.stats()

        def stats(self):
            c = {"queued": 0, "running": 0, "done": 0, "failed": 0, "cancelled": 0, "skipped": 0}
            for j in self.jobs:
                c[j.state] += 1
            return {**c, "concurrency": self.concurrency, "maxQueue": self.max_queue, "closed": self.closed}

        def submit(self, fn, *, label=None, after=(), priority=0):
            """Queues `async fn()` (or a plain function) and returns its job."""
            return self._add("fn", fn, label, after, priority)

        def subagent(self, task, *, label=None, after=(), priority=0, **options):
            """Queues a job that starts a subagent (options as for `subagent()`, without signal), waits for it and returns the text it
            reported; any outcome but completed fails the job."""
            if "signal" in options:
                raise TypeError("a pool job has no signal; cancel the job instead")
            start = subagent(task, **options)

            async def run():
                h = await start
                job.subagent = h
                try:
                    v = await h.wait()
                except asyncio.CancelledError:
                    try:
                        await h.cancel()
                    except BaseException:
                        pass
                    raise
                if not v["ok"]:
                    raise _outcome_error(v)
                return h._row(None)["text"]

            job = self._add("subagent", run, label, after, priority)
            return job

        def _add(self, kind, fn, label, after, priority):
            self._check()
            if self.closed:
                raise ToolError("InvalidRequest", "the pool is closed")
            if not callable(fn):
                raise TypeError("a job is a function")
            if sum(1 for j in self.jobs if j.state == "queued") >= self.max_queue:
                raise ToolError("RateLimited", "the pool already has %d jobs waiting; wait for some (join) before adding more" % self.max_queue)
            for d in after:
                if not isinstance(d, _Job) or d.pool is not self:
                    raise ToolError("InvalidRequest", "after takes jobs of the same pool")
            self._seq += 1
            job = _Job(self, "j%d" % self._seq, label, fn, after, int(priority), kind)
            self.jobs.append(job)
            self._pump()
            return job

        def _check(self):
            if self._gen != bridge.gen:
                raise ToolError("Cancelled", "this pool belongs to a kernel state that was reset")

        def _running(self, kind=None):
            return sum(1 for j in self.jobs if j.state == "running" and (kind is None or j.kind == kind))

        def _finish(self, job, state, value=None, error=None):
            if job.state in ("done", "failed", "cancelled", "skipped"):
                return
            job.state, job.value, job.error = state, value, error
            if job.done is not None:
                job.done.set()
            if len(self.jobs) > 1024:
                recent = len(self.jobs) - 512
                self.jobs = [j for i, j in enumerate(self.jobs) if i >= recent or j.state in ("queued", "running")]
            self._pump()

        def _cancel_job(self, job, why):
            if job.state == "queued":
                self._finish(job, "cancelled", error=ToolError("Cancelled", why))
            elif job.state == "running":
                if job.task is not None:
                    job.task.cancel()
                self._finish(job, "cancelled", error=ToolError("Cancelled", why))

        def _pump(self):
            if self._gen != bridge.gen or self._cancelled:
                return
            changed = True
            while changed:
                changed = False
                for j in self.jobs:
                    if j.state == "queued" and any(d.state in ("failed", "cancelled", "skipped") for d in j.after):
                        self._finish(j, "skipped", error=ToolError("DependencyFailed", "a job this one waits for did not succeed"))
                        changed = True
            ready = [j for j in self.jobs if j.state == "queued" and all(d.state == "done" for d in j.after)]
            ready.sort(key=lambda j: -j.priority)  # stable: submission order within a priority
            for j in ready:
                if j.state != "queued":
                    continue  # a job that ran at once (an eager task) pumped the pool itself and started this one
                if self._running() >= self.concurrency:
                    break
                if j.kind == "subagent" and self._running("subagent") >= (self._run_limit if self._run_limit is not None else 1):
                    continue
                j.state = "running"
                j.task = kernel.loop.create_task(self._run(j))
                j.task.add_done_callback(lambda t: t.cancelled() or t.exception())  # retrieved; the job records its own outcome

        async def _capacity(self):
            if self._run_limit is not None and time.monotonic() - self._capacity_at < 10:
                return
            self._capacity_at = time.monotonic()
            try:
                cap = await call("subagent_capacity", {})
                if cap.get("ready") is not True:
                    raise ToolError("UnsupportedCapability", "subagents are not available: %s" % (cap.get("reason") or "not ready"))
                self._run_limit = max(1, min(int(cap.get("maxRunning") or 1), _MAX_SUBAGENTS_RUNNING, self.concurrency))
                self._pump()
            except ToolError as e:
                if e.code == "UnsupportedCapability":
                    raise
                self._run_limit = 1  # capacity unknown: run subagents one at a time

        async def _run(self, job):
            try:
                if job.kind == "subagent":
                    await self._capacity()
                out = job.fn()
                if inspect.isawaitable(out):
                    out = await out
                self._finish(job, "done", value=out)
            except asyncio.CancelledError:
                self._finish(job, "cancelled", error=ToolError("Cancelled", "the job was cancelled"))
                raise
            except ToolError as e:
                self._finish(job, "failed", error=e)
            except Exception as e:
                self._finish(job, "failed", error=e)

        def cancel(self):
            """Cancels everything: queued jobs never run, running jobs are cancelled (a subagent job also cancels its run)."""
            self.closed = True
            self._cancelled = True  # nothing new starts, whatever finishes meanwhile
            for j in list(self.jobs):
                self._cancel_job(j, "the pool was cancelled")

        def close(self):
            """Stops accepting jobs; the ones already added still run (use `await pool.join()` to wait for them)."""
            self.closed = True

        def join(self, timeout_ms=None, signal=None):
            """Waits for every job and returns their rows in submission order. Timeout and abort leave the jobs running and mark the
            unfinished rows with the error; they never raise."""

            return _Op(lambda: _wait_items(list(self.jobs), timeout_ms, signal), False)

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            self.cancel()
            tasks = [j.task for j in self.jobs if j.task is not None and not j.task.done()]
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)

        def _end(self):
            self.cancel()

    def workpool(concurrency=2, *, max_queue=64, label=None):
        """A bounded pool of concurrent jobs: `pool = workpool(3)`, `pool.submit(fn)`, `pool.subagent(task)`, `await pool.join()`."""
        return WorkPool(concurrency, max_queue, label)

    async def _wait_all(handles, timeout_ms, signal):
        items = list(handles)
        if len(items) > _MAX_BARRIER:
            raise ToolError("InvalidRequest", "wait takes at most %d handles" % _MAX_BARRIER)
        for h in items:
            if not isinstance(h, (Subagent, _Job)):
                raise TypeError("wait takes subagent handles and work pool jobs")
        return await _wait_items(items, timeout_ms, signal)

    async def _wait_items(items, timeout_ms, signal):
        rows = [None] * len(items)
        errors = {}

        async def one(i, h):
            rows[i] = await h._barrier(timeout_ms, signal)

        async def group(handles):
            errors.update(await _wait_runs(handles, timeout_ms, signal))

        runs = list(dict.fromkeys(h for h in items if isinstance(h, Subagent)))
        tasks = [asyncio.ensure_future(one(i, h)) for i, h in enumerate(items) if isinstance(h, _Job)]
        tasks += [asyncio.ensure_future(group(runs[i:i + _MAX_RUNS_PER_WAIT])) for i in range(0, len(runs), _MAX_RUNS_PER_WAIT)]
        try:
            await asyncio.gather(*tasks)
        except BaseException:
            for t in tasks:
                t.cancel()
            raise
        for i, h in enumerate(items):
            if isinstance(h, Subagent):
                rows[i] = h._row(errors.get(h))
        return rows

    def wait(handles, *, timeout_ms=None, signal=None):
        """A barrier: waits for subagent handles and pool jobs together and returns one row per handle in the order given. A handle that
        failed, timed out or was aborted is a row with ok=False and an error {code, message}; the others are unaffected."""
        if isinstance(handles, (Subagent, _Job)):
            handles = [handles]
        return _Op(lambda: _wait_all(handles, timeout_ms, signal), False)

    def helper_help(name):
        def availability():
            try:
                cap = _Op(lambda: call("subagent_capacity", {})).result()
            except ToolError as e:
                return "unavailable (%s: %s)" % (e.code, e.message)
            if cap.get("ready") is True:
                return "available (%s of at most %s running)" % (cap.get("running"), cap.get("maxRunning"))
            return "unavailable (%s)" % (cap.get("reason") or "not ready")

        docs = {
            "subagent": "subagent(task, title=, workload=, model=, effort=, scopes=, policy=, capabilities=, agent=, budget=, signal=): starts a bounded task on the owner's model APIs: %s. Returns a handle once the run was admitted: id, status(), wait(timeout_ms, signal), cancel(), result(); every method can be awaited or blocked on with .result(). scopes is a subset of read, write, execute, network, default read; a subagent cannot start subagents. Runs a cell started end as cancelled when its execute call ends, however it ends: start work that must outlive the call with the subagent_start tool directly (as its own MCP call, not from a cell). A wait that times out or is aborted leaves the run alone. States: queued, running, completed, failed, cancelled, interrupted, unknown; only completed is a success, and unknown means a call with effects could not be verified: check before starting the task again. result() is {runId, text, truncated, state}; the text is unverified data." % (availability() if name == "subagent" else ""),
            "wait": "wait(handles, timeout_ms=None, signal=None): a barrier over subagent handles and work pool jobs; one row per handle in order; a failed, timed-out or aborted handle is a row with ok=False and an error, never an exception. Await it. For several runs prefer it to separate handle.wait() calls: it asks once for all of them. signal: Abort() or any object with is_set().",
            "workpool": "workpool(concurrency=2, max_queue=64): bounded concurrent jobs: pool.submit(fn, label=, after=[jobs], priority=), pool.subagent(task, ...), await pool.join(), pool.cancel(), pool.close(), async with pool. At most 4 subagent jobs run at once. A pool ends with its cell.",
            "completion": "completion() and judge() are not available: CodeMCP has no model-completion capability, and they are not simulated.",
        }
        docs["judge"] = docs["completion"]
        if name is None:
            return ["", "Helpers of this kernel:", "  subagent(task, ...): starts a bounded task on the owner's model APIs: " + availability(), "  wait(handles, ...): a barrier over subagent handles and work pool jobs", "  workpool(concurrency, ...): bounded concurrent jobs", "  completion(), judge(): not available (no model-completion capability in CodeMCP)", '  tool.help("subagent") describes one.']
        return [docs[name]] if name in docs else None

    bridge.helper_help = helper_help
    builtins.subagent = subagent
    builtins.wait = wait
    builtins.workpool = workpool
    builtins.Abort = Abort
    builtins.Subagent = Subagent
    builtins.WorkPool = WorkPool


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
        if kernel.running and ctl.may_interrupt():
            raise KeyboardInterrupt()

    signal.signal(signal.SIGINT, on_sigint)
    _helpers(kernel)
    kernel.bridge.configure(hello.get("bridge"))
    kernel._new_loop()

    def in_forked_child():
        if ctl.fd is not None:  # not in a child of a child, where these numbers may name other files by now
            os.close(in_fd)
        ctl.forked()
        out.forked()
        kernel.bridge.enabled = False

    if hasattr(os, "register_at_fork"):
        os.register_at_fork(after_in_child=in_forked_child)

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
