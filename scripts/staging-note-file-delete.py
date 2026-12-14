#!/usr/bin/env python3
"""Delete one staging upload through anchored POSIX directory descriptors.

No shell, credentials, logging of locators, recursive removal, or directory
creation. Symlink swaps cannot redirect unlink to their targets. The service UID
and host administrators remain trusted: this is not a sandbox against processes
that can move already-open directory inodes, replace this helper, or remount data.
"""
import errno
import json
import os
import re
import stat
import sys

STAGING_ROOT = "/var/www/manliaoxiaoji-staging/uploads"
ISOLATION_ID = "isolated-test-20261111-01"
ISOLATED_ROOT = "/var/www/manliaoxiaoji-staging/shared/isolated-test-20261111-01/uploads"
STAGING_MODE = "first-trial-20cny-29-v1"
UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
KEY = re.compile(r"[A-Za-z0-9_-]{1,128}/(?:" + UUID +
                 r"\.(?:jpg|png|webp|gif)|profile/" + UUID + r"\.webp)\Z")
SAFE_OS_CODES = {errno.EACCES, errno.EPERM, errno.EROFS, errno.EBUSY, errno.ENOSPC, errno.EIO}


class Refused(Exception):
    def __init__(self, code):
        self.code = code


def refuse(code):
    raise Refused(code)


def checked_root(request):
    root = request.get("root")
    if not isinstance(root, str) or not root.startswith("/") or "\x00" in root:
        refuse("CLEANUP_ROOT_REQUIRED")
    if root != os.path.normpath(root) or "//" in root:
        refuse("CLEANUP_ROOT_REQUIRED")
    test_root = request.get("testRoot")
    isolation_id = request.get("isolationId")
    isolated_parent = os.path.dirname(ISOLATED_ROOT)
    if (isolation_id is not None or root == isolated_parent or
            root.startswith(isolated_parent + "/")):
        if (isolation_id != ISOLATION_ID or root != ISOLATED_ROOT or
                request.get("mode") != STAGING_MODE or
                request.get("appEnv") != "production" or request.get("nodeEnv") != "production" or
                test_root is not None):
            refuse("CLEANUP_ROOT_REQUIRED")
        return root, None
    if test_root is not None:
        if (request.get("appEnv") != "test" or request.get("nodeEnv") != "test" or
                test_root != root or request.get("mode") is not None):
            refuse("CLEANUP_ROOT_REQUIRED")
        fixture = os.path.dirname(root)
        # realpath is only used to identify the OS temp base, never to turn an
        # untrusted target path into authority for the deletion.
        temp_base = os.path.realpath("/tmp")
        if (os.path.basename(root) != "uploads" or os.path.dirname(fixture) != temp_base or
                not re.fullmatch(r"mlxj-note-(?:pg|path)-[A-Za-z0-9_-]+", os.path.basename(fixture))):
            refuse("CLEANUP_ROOT_REQUIRED")
        return root, fixture
    if root != STAGING_ROOT or request.get("mode") != STAGING_MODE:
        refuse("CLEANUP_ROOT_REQUIRED")
    return root, None


def directory_flags():
    if (os.name != "posix" or not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY") or
            os.open not in os.supports_dir_fd or os.unlink not in os.supports_dir_fd):
        refuse("CLEANUP_HELPER_UNAVAILABLE")
    return os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)


def open_root(root, fixture, flags):
    fd = os.open("/", flags)
    try:
        current = ""
        for part in root.split("/")[1:]:
            current += "/" + part
            try:
                child = os.open(part, flags, dir_fd=fd)
            except OSError as error:
                # A missing/moved root is a configuration failure, not a
                # successfully removed upload; retain its queue task.
                if error.errno == errno.ENOENT:
                    refuse("CLEANUP_ROOT_REQUIRED")
                raise
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            if current == fixture:
                if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
                    refuse("CLEANUP_ROOT_REQUIRED")
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) & 0o022:
            refuse("CLEANUP_ROOT_REQUIRED")
        return fd
    except BaseException:
        os.close(fd)
        raise


def remove_upload(request):
    if not isinstance(request, dict):
        refuse("CLEANUP_ROOT_REQUIRED")
    key = request.get("storageKey")
    if not isinstance(key, str) or not KEY.fullmatch(key):
        refuse("CLEANUP_INVALID_KEY")
    root, fixture = checked_root(request)
    flags = directory_flags()
    root_fd = open_root(root, fixture, flags)
    parent_fd = root_fd
    try:
        for part in key.split("/")[:-1]:
            try:
                child = os.open(part, flags, dir_fd=parent_fd)
            except FileNotFoundError:
                return
            if parent_fd != root_fd:
                os.close(parent_fd)
            parent_fd = child
        leaf = key.rsplit("/", 1)[1]
        try:
            info = os.stat(leaf, dir_fd=parent_fd, follow_symlinks=False)
        except FileNotFoundError:
            return
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid():
            refuse("CLEANUP_UNSAFE_PATH")
        # Even a post-stat swap to a symlink cannot follow its target: unlinkat
        # removes the directory entry itself. Directory FDs likewise prevent
        # parent symlink substitutions from redirecting this operation.
        try:
            os.unlink(leaf, dir_fd=parent_fd)
        except FileNotFoundError:
            pass
    finally:
        if parent_fd != root_fd:
            os.close(parent_fd)
        os.close(root_fd)


def run(request):
    try:
        remove_upload(request)
        return {"ok": True}
    except Refused as error:
        return {"ok": False, "code": error.code}
    except OSError as error:
        code = errno.errorcode.get(error.errno) if error.errno in SAFE_OS_CODES else "CLEANUP_UNSAFE_PATH"
        return {"ok": False, "code": code}
    except Exception:
        return {"ok": False, "code": "CLEANUP_HELPER_UNAVAILABLE"}


if __name__ == "__main__":
    try:
        raw = sys.stdin.buffer.read(8193)
        if len(raw) > 8192:
            refuse("CLEANUP_ROOT_REQUIRED")
        result = run(json.loads(raw))
    except Exception:
        result = {"ok": False, "code": "CLEANUP_HELPER_UNAVAILABLE"}
    print(json.dumps(result, separators=(",", ":")))
