"""Restore the six synthetic D-FS01 fixture trees at the first protected read.

The external owner authenticates the SQ0 receipt and snapshot, maintains exclusive
custody, and reaps every writer before restore. SQ0 retains the parent directories.
"""

import os
import re
import stat
from contextlib import ExitStack

_FLAGS = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
_PREFIXES = {"container": ("d-fs-positive",), "ordinary_root": ("d19", "d20", "d21", "d23", "d24")}


def _need(value):
    if not value:
        raise ValueError("fixture recovery identity or scope differs")


def _identity(value):
    return [value.st_dev, value.st_ino, value.st_mode, value.st_uid]


def _parents(stack, receipt):
    parents = {}
    for name in _PREFIXES:
        row = receipt[name]
        fd = os.open(row["path"], _FLAGS)
        stack.callback(os.close, fd)
        st = os.fstat(fd)
        _need(
            (str(st.st_dev), str(st.st_ino)) == (row["dev"], row["ino"])
            and st.st_uid == os.geteuid()
            and stat.S_IMODE(st.st_mode) == 0o700
        )
        parents[name] = fd
    return parents


def _tree(parent, name, root_dev):
    st = os.stat(name, dir_fd=parent, follow_symlinks=False)
    _need(st.st_dev == root_dev and st.st_uid == os.geteuid())
    tree = {"identity": _identity(st)}
    if stat.S_ISDIR(st.st_mode):
        fd = os.open(name, _FLAGS, dir_fd=parent)
        try:
            _need(os.path.samestat(st, os.fstat(fd)))
            tree["children"] = {n: _tree(fd, n, root_dev) for n in sorted(os.listdir(fd))}
        finally:
            os.close(fd)
    else:
        _need(stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode))
    return tree


def _matched(names, group):
    found = {}
    for name in names:
        for prefix in _PREFIXES[group]:
            if re.fullmatch("pbdep-b05-" + prefix + "-[a-z0-9_]{8}", name):
                _need(prefix not in found)
                found[prefix] = name
    return found


def observe(receipt, *, interrupted):
    """Record this case's six roots, or certify their absence on normal exit."""
    with ExitStack() as stack:
        groups = {}
        for group, fd in _parents(stack, receipt).items():
            names = _matched(os.listdir(fd), group)
            _need(set(names) == (set(_PREFIXES[group]) if interrupted else set()))
            trees = {name: _tree(fd, name, os.fstat(fd).st_dev) for name in names.values()}
            _need(all("children" in tree for tree in trees.values()))
            groups[group] = {"parent": _identity(os.fstat(fd)), "trees": trees}
        return {"version": 1, "interrupted": interrupted, "groups": groups}


def _compare(actual, expected):
    _need(actual["identity"] == expected["identity"])
    if "children" in actual:
        for name, child in actual["children"].items():
            _need(name in expected["children"])
            _compare(child, expected["children"][name])


def _remove(parent, name, tree):
    st = os.stat(name, dir_fd=parent, follow_symlinks=False)
    _need(_identity(st) == tree["identity"])
    if "children" in tree:
        fd = os.open(name, _FLAGS, dir_fd=parent)
        try:
            _need(os.path.samestat(os.fstat(fd), st))
            for child in os.listdir(fd):
                _need(child in tree["children"])
                _remove(fd, child, tree["children"][child])
        finally:
            os.close(fd)
        _need(os.path.samestat(st, os.stat(name, dir_fd=parent, follow_symlinks=False)))
        os.rmdir(name, dir_fd=parent)
    else:
        os.unlink(name, dir_fd=parent)


def restore(receipt, custody):
    """Remove extant recorded objects. A retry accepts already removed objects."""
    with ExitStack() as stack:
        parents = _parents(stack, receipt)
        _need(
            custody["version"] == 1
            and set(custody["groups"]) == set(parents)
            and type(custody["interrupted"]) is bool
        )
        pending = []
        for group, fd in parents.items():
            observed = custody["groups"][group]
            _need(observed["parent"] == _identity(os.fstat(fd)))
            expected = observed["trees"]
            prefixes = set(_PREFIXES[group]) if custody["interrupted"] else set()
            matched = _matched(expected, group)
            _need(set(matched) == prefixes and set(matched.values()) == set(expected))
            for name in _matched(os.listdir(fd), group).values():
                _need(name in expected and "children" in expected[name])
                actual = _tree(fd, name, os.fstat(fd).st_dev)
                _compare(actual, expected[name])
                pending.append((fd, name, actual))
        for fd, name, tree in pending:
            _remove(fd, name, tree)
        _need(all(not _matched(os.listdir(fd), group) for group, fd in parents.items()))
    return len(pending)
