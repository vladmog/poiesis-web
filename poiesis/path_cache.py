"""Disposable binary pen paths shared by projects in the same Studio library."""
from collections import OrderedDict
from functools import lru_cache
from threading import Lock

import hashlib
import json
import os
from pathlib import Path
import struct
from tempfile import NamedTemporaryFile
import zlib

# Bump when a change to any source renderer changes pen geometry.
# Geometry caches include the active outline font, including a local replacement.
FORMAT = (2, os.environ.get('POIESIS_HELVETICA', 'system'))
BUDGET = 256 * 1024 * 1024
MAX_ENTRY = 64 * 1024 * 1024
POINT = struct.Struct('<dd')
COUNT = struct.Struct('<I')


def file_stamp(path):
    stat = path.stat()
    return (str(path.resolve()), stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)


@lru_cache(maxsize=512)
def _asset_digest(stamp):
    digest = hashlib.sha256()
    with open(stamp[0], 'rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def asset_key(path):
    """Identical asset copies address one render; a file edit invalidates the digest."""
    return (path.suffix.lower(), _asset_digest(file_stamp(path)))


def directory_stamp(directory):
    return [file_stamp(p) for p in sorted(directory.rglob('*'))
            if '__pycache__' not in p.parts and p.is_file() and not p.name.startswith('.')]


def _unpack(blob):
    info_size, = COUNT.unpack_from(blob)
    offset = COUNT.size + info_size
    info = json.loads(blob[COUNT.size:offset])
    lines = []
    view = memoryview(blob)
    while offset < len(blob):
        n, = COUNT.unpack_from(blob, offset)
        offset += COUNT.size
        end = offset + n * POINT.size
        if end > len(blob):
            raise ValueError("truncated path")
        lines.append(list(POINT.iter_unpack(view[offset:end])))
        offset = end
    return lines, info


def rendered(project, key, draw):
    if project is None:
        return draw()
    directory = Path(project).parent / '.pen-path-cache'
    token = hashlib.sha256(json.dumps([FORMAT, key], sort_keys=True).encode()).hexdigest()
    entry = directory / token
    try:
        with entry.open('rb') as f:
            if os.fstat(f.fileno()).st_size <= MAX_ENTRY:
                decoder = zlib.decompressobj()
                blob = decoder.decompress(f.read(), MAX_ENTRY + 1)
                if decoder.eof and len(blob) <= MAX_ENTRY:
                    return _unpack(blob)
    except (OSError, ValueError, struct.error, zlib.error):
        pass
    lines, info = draw()
    tmp = None
    try:
        metadata = json.dumps(info).encode()
        if len(metadata) + sum(4 + 16*len(line) for line in lines) + 4 > MAX_ENTRY:
            return lines, info
        blob = bytearray(COUNT.pack(len(metadata)) + metadata)
        for line in lines:
            blob.extend(COUNT.pack(len(line)))
            blob.extend(b''.join(POINT.pack(x,y) for x,y in line))
        directory.mkdir(exist_ok=True)
        with NamedTemporaryFile(dir=directory, prefix='.write-', delete=False) as f:
            tmp = Path(f.name)
            f.write(zlib.compress(blob, 1))
        tmp.replace(entry)
        files = [(p.stat(), p) for p in directory.iterdir() if not p.name.startswith('.')]
        size = sum(s.st_size for s,p in files)
        for s,p in sorted(files,key=lambda pair:pair[0].st_mtime_ns):
            if size <= BUDGET:
                break
            p.unlink(missing_ok=True)
            size -= s.st_size
    except OSError:
        pass  # Cache availability never determines whether a project can open.
    finally:
        if tmp is not None and tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
    return lines, info


class RecentPlans:
    """Keep recent compressed canvas responses in RAM across undo and redo."""
    budget = 32 * 1024**2

    def __init__(self):
        self.entries = OrderedDict()
        self.lock = Lock()
        self.size = 0

    def remember(self, key, packed, bounds):
        size = len(packed) + len(bounds)
        if size > self.budget:
            return
        with self.lock:
            if key in self.entries:
                self.entries.move_to_end(key)
                return
            while self.entries and (self.size + size > self.budget or len(self.entries) >= 24):
                _, (old, old_bounds) = self.entries.popitem(last=False)
                self.size -= len(old) + len(old_bounds)
            self.entries[key] = packed, bounds
            self.size += size

    def get(self, key):
        with self.lock:
            entry = self.entries.get(key)
            if entry:
                self.entries.move_to_end(key)
            return entry


def _replace_cache_file(path, data):
    tmp = None
    try:
        with NamedTemporaryFile(dir=path.parent, prefix=path.name + "-", delete=False) as stream:
            tmp = Path(stream.name)
            stream.write(data)
        tmp.replace(path)
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def read_canvas(project, key, recent=None):
    """Return the exact display response and its export/parking metadata."""
    from .canvas_bounds import FILE
    entry = recent.get((project, key)) if recent else None
    target = project / ".canvas-plan"
    try:
        on_disk = False
        try:
            with target.open("rb") as stream:
                on_disk = stream.readline(66) == key
                if not entry and on_disk and os.fstat(stream.fileno()).st_size <= MAX_ENTRY:
                    packed = stream.read()
                elif not entry:
                    return None
        except FileNotFoundError:
            if not entry:
                return None
        if entry:
            packed, bounds = entry
        decoder = zlib.decompressobj()
        raw = decoder.decompress(packed, MAX_ENTRY + 1)
        if decoder.eof and len(raw) <= MAX_ENTRY:
            header, body = raw.split(b'\n', 1)
            metadata = json.loads(header)
            try:
                if entry and not on_disk:
                    _replace_cache_file(target, key + packed)
                    _replace_cache_file(project / FILE, bounds)
                elif recent and not entry:
                    recent.remember((project, key), packed, (project / FILE).read_bytes())
            except OSError:
                pass
            return metadata, body
    except (OSError, ValueError, zlib.error):
        pass
    return None


def write_canvas(project, key, metadata, plan, recent=None):
    from .canvas_bounds import FILE
    body = json.dumps(plan, separators=(',', ':'), allow_nan=False).encode()
    header = json.dumps(metadata, separators=(',', ':')).encode()
    if len(body) + len(header) + 1 <= MAX_ENTRY:
        try:
            packed = zlib.compress(header + b'\n' + body, 1)
            _replace_cache_file(project / ".canvas-plan", key + packed)
            if recent:
                recent.remember((project, key), packed, (project / FILE).read_bytes())
        except OSError:
            pass
    return body
