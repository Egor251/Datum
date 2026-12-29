from __future__ import annotations

from contextlib import contextmanager


@contextmanager
def exclusive_lock(lock_file):
    """Cross-platform exclusive file lock (POSIX fcntl / Windows msvcrt)."""
    try:
        import fcntl  # type: ignore
    except Exception:
        fcntl = None
    try:
        import msvcrt  # type: ignore
    except Exception:
        msvcrt = None

    if fcntl is not None:
        fcntl.flock(lock_file, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock_file, fcntl.LOCK_UN)
        return

    if msvcrt is not None:
        lock_file.seek(0)
        try:
            lock_file.write("0")
            lock_file.flush()
        except Exception:
            pass
        lock_file.seek(0)
        msvcrt.locking(lock_file.fileno(), msvcrt.LK_LOCK, 1)
        try:
            yield
        finally:
            try:
                lock_file.seek(0)
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
            except Exception:
                pass
        return

    # No locking backend available; best-effort.
    yield
