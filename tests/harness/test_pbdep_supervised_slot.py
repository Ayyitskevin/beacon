"""Frozen slot order, fail-fast handoff and sole D21 ownership."""

import sys
from pathlib import Path
from unittest.mock import patch

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize(("slot", "count"), [("SQ3", 28), ("SQ4", 65)])
def test_frozen_worker_schedule(monkeypatch, slot, count):
    monkeypatch.syspath_prepend(str(ROOT))
    with patch.dict(sys.modules):
        from scripts.qualification.pbdep.tests import checks

    schedule = checks.supervised_schedule(slot)
    flat = [name for _, names in schedule for name in names]
    assert flat == list(checks._SLOT_SELECTORS[slot])
    assert len(flat) == len(set(flat)) == count
    assert [mode for mode, _ in schedule if mode != "ordinary"] == [
        "--original-d-fs01",
        "--original-d-preimage01",
        "--original-d04-migration01",
    ]
    assert all(len(names) == 1 for mode, names in schedule if mode != "ordinary")


def test_first_error_preserves_prefix_and_stops_dispatch(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
    with patch.dict(sys.modules):
        from scripts.qualification.pbdep import supervised_slot as runner

    names = list(runner.checks._SLOT_SELECTORS["SQ4"])
    profile = {
        "slot": "SQ4",
        "selectors": names,
        "hardlink_allowance": {"slot": "SQ4", "control_id": "B05-D21-INODE01", "max_calls": 1},
    }
    monkeypatch.setattr(
        runner.checks, "_validate_runner_profile", lambda *_: (profile, (), (), (), ())
    )
    monkeypatch.setattr(runner, "_head", lambda _: "1" * 40)
    seen = []

    def fail_first(worker_profile, ordinal, selection, _deadline):
        seen.append(ordinal)
        assert worker_profile["hardlink_allowance"] is None
        assert selection[0] == names[0]
        return {
            "exit": 1,
            "terminal": {
                "outcome": "FAIL",
                "link_count": 0,
                "attempted_selectors": names[:1],
                "returned_selectors": names[:1],
            },
        }

    monkeypatch.setattr(runner, "_ordinary", fail_first)
    result = runner.run_slot(profile)
    assert seen == [0]
    assert result["outcome"] == "FAIL"
    assert result["attempted_selectors"] == result["returned_selectors"] == names[:1]
    assert result["unattempted_selectors"] == names[1:]
    assert result["link_count"] == 0
