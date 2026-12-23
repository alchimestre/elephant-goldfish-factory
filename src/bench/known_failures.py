"""Pytest plugin: records the tests that fail on the untouched code, then leaves them out of every later run.

Tests listed in ISOLATED fail when they share a process with the whole suite. Each runs in its own process, and their
files go first, because a new process inherits what earlier tests left behind."""
import os
import sys

import pytest

KNOWN = "/cache/known-failures"
ISOLATED = "/cache/isolated"
RECORDING = os.environ.get("RECORD_FAILURES")


def entries(path):
    if RECORDING == path or not os.path.exists(path):
        return set()
    with open(path) as lines:
        return set(lines.read().splitlines())


def record(report):
    if RECORDING and report.failed:
        with open(RECORDING, "a") as lines:
            lines.write(report.nodeid + "\n")


pytest_runtest_logreport = record
pytest_collectreport = record


def pytest_configure(config):
    config.option.ignore = (config.option.ignore or []) + [entry for entry in entries(KNOWN) if "::" not in entry]


def pytest_collection_modifyitems(items):
    skipped = entries(KNOWN)
    items[:] = [item for item in items if item.nodeid not in skipped]
    isolated = entries(ISOLATED)
    files = {entry.split("::")[0] for entry in isolated}
    items.sort(key=lambda item: item.nodeid.split("::")[0] not in files)
    for item in items:
        if item.nodeid in isolated:
            item.add_marker(pytest.mark.forked)


def pytest_sessionfinish(session, exitstatus):
    session.config.known_failures_status = int(exitstatus)


# Some old suites crash the interpreter while it shuts down, after every result is in.
def pytest_unconfigure(config):
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(getattr(config, "known_failures_status", 1))
