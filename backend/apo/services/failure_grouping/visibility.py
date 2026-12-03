"""What a stored grouping shows: the run window and resolved groups.

The stored result keeps every run it grouped. A run leaves what the map shows
when it is older than the project's window or belongs to a resolved group. A
resolution records the group's run ids, so it outlives refreshes: a resolved
run is still grouped (its summary is cached, so that costs nothing) but never
shown, and a new failure of the same kind brings the group back with only the
new runs, marked with when it was resolved.
"""

from __future__ import annotations

import secrets
from datetime import datetime, timedelta, timezone

from sqlmodel import Session

from apo.models.db import FailureGroupingSettingsDB, FailureGroupingStateDB
from apo.models.schemas import JsonValue

from .types import FailureGroupingError, as_dict, as_list, as_utc


def window_cutoff(
    settings: FailureGroupingSettingsDB, now: datetime | None = None
) -> datetime | None:
    if not settings.window_days:
        return None
    return (now or datetime.now(timezone.utc)) - timedelta(days=settings.window_days)


def resolutions(state: FailureGroupingStateDB) -> list[dict[str, object]]:
    return [item for raw in state.resolutions_json or [] if (item := as_dict(raw)) is not None]


def resolved_run_ids(state: FailureGroupingStateDB) -> set[str]:
    return {
        run_id
        for item in resolutions(state)
        for run_id in as_list(item.get("run_ids")) or []
        if isinstance(run_id, str)
    }


def prune_old_runs(
    result: dict[str, JsonValue], cutoff: datetime | None
) -> dict[str, JsonValue]:
    """Drop runs older than the window from a stored result, so it stops growing."""
    if cutoff is None:
        return result
    groups: list[object] = []
    for item in as_list(result.get("groups")) or []:
        group = as_dict(item)
        if group is None:
            continue
        runs = [
            run
            for value in as_list(group.get("runs")) or []
            if (run := as_dict(value)) is not None and keeps_run(run, cutoff, set())
        ]
        if runs:
            groups.append({**group, "runs": runs, "size": len(runs)})
    outlier_runs = [
        run
        for value in as_list(result.get("outlier_runs")) or []
        if (run := as_dict(value)) is not None and keeps_run(run, cutoff, set())
    ]
    dropped = {
        run_id
        for value in as_list(result.get("outlier_runs")) or []
        if (run := as_dict(value)) is not None
        and isinstance(run_id := run.get("run_id"), str)
        and not keeps_run(run, cutoff, set())
    }
    outliers = [
        run_id
        for run_id in as_list(result.get("outliers")) or []
        if not (isinstance(run_id, str) and run_id in dropped)
    ]
    return {
        **result,
        "groups": groups,
        "outliers": list[object](outliers),
        "outlier_runs": list[object](outlier_runs),
    }


def run_time(run: dict[str, object]) -> datetime | None:
    for key in ("completed_at", "started_at"):
        value = run.get(key)
        if isinstance(value, str) and value:
            try:
                return as_utc(datetime.fromisoformat(value))
            except ValueError:
                continue
    return None


def keeps_run(run: dict[str, object], cutoff: datetime | None, resolved: set[str]) -> bool:
    if run.get("run_id") in resolved:
        return False
    if cutoff is None:
        return True
    at = run_time(run)
    # A run without a time (older results) cannot be placed, so it stays.
    return at is None or at >= cutoff


def visible_result(
    raw: dict[str, JsonValue],
    cutoff: datetime | None,
    resolved_items: list[dict[str, object]],
) -> dict[str, object]:
    """The stored result without old or resolved runs; groups left empty drop out.

    A group that still has runs after one of its namesakes was resolved carries
    ``resolved_at``: it failed again since.
    """
    resolved = {
        run_id
        for item in resolved_items
        for run_id in as_list(item.get("run_ids")) or []
        if isinstance(run_id, str)
    }
    last_resolved: dict[str, str] = {}
    for item in resolved_items:
        name, at = item.get("name"), item.get("resolved_at")
        if isinstance(name, str) and isinstance(at, str) and at > last_resolved.get(name, ""):
            last_resolved[name] = at
    groups: list[object] = []
    for item in as_list(raw.get("groups")) or []:
        group = as_dict(item)
        if group is None:
            continue
        runs = [
            run
            for value in as_list(group.get("runs")) or []
            if (run := as_dict(value)) is not None and keeps_run(run, cutoff, resolved)
        ]
        if runs:
            shown: dict[str, object] = {**group, "runs": runs, "size": len(runs)}
            name = group.get("name")
            if isinstance(name, str) and name in last_resolved:
                shown["resolved_at"] = last_resolved[name]
            groups.append(shown)
    outlier_runs = [
        run
        for value in as_list(raw.get("outlier_runs")) or []
        if (run := as_dict(value)) is not None and keeps_run(run, cutoff, resolved)
    ]
    timed = {
        run_id
        for value in as_list(raw.get("outlier_runs")) or []
        if (run := as_dict(value)) is not None and isinstance(run_id := run.get("run_id"), str)
    }
    kept = {run["run_id"] for run in outlier_runs}
    outliers = [
        run_id
        for run_id in as_list(raw.get("outliers")) or []
        if isinstance(run_id, str)
        and (run_id in kept or (run_id not in timed and run_id not in resolved))
    ]
    return {**raw, "groups": groups, "outliers": outliers, "outlier_runs": outlier_runs}


def resolve_group(
    session: Session,
    state: FailureGroupingStateDB,
    group_name: str,
    resolved_by: str | None,
) -> FailureGroupingStateDB:
    """Resolve the group named ``group_name``: all of its runs leave the result."""
    group = next(
        (
            found
            for item in as_list((state.groups_json or {}).get("groups")) or []
            if (found := as_dict(item)) is not None and found.get("name") == group_name
        ),
        None,
    )
    if group is None:
        raise FailureGroupingError(f"no failure group named {group_name!r}")
    already = resolved_run_ids(state)
    run_ids = [
        run_id
        for value in as_list(group.get("runs")) or []
        if (run := as_dict(value)) is not None
        and isinstance(run_id := run.get("run_id"), str)
        and run_id not in already
    ]
    if not run_ids:
        raise FailureGroupingError(f"failure group {group_name!r} has no open runs")
    entry: dict[str, object] = {
        "id": f"res_{secrets.token_hex(6)}",
        "name": group_name,
        "description": str(group.get("description", "")),
        "run_ids": list[object](run_ids),
        "resolved_at": datetime.now(timezone.utc).isoformat(),
        "resolved_by": resolved_by,
    }
    state.resolutions_json = [*(state.resolutions_json or []), entry]
    session.add(state)
    session.commit()
    session.refresh(state)
    return state


def reopen_group(
    session: Session, state: FailureGroupingStateDB, resolution_id: str
) -> FailureGroupingStateDB:
    """Undo a resolution: its runs return to the result they are still stored in."""
    kept = [
        raw
        for raw in state.resolutions_json or []
        if (item := as_dict(raw)) is None or item.get("id") != resolution_id
    ]
    if len(kept) == len(state.resolutions_json or []):
        raise FailureGroupingError(f"no resolution {resolution_id!r}")
    state.resolutions_json = kept
    session.add(state)
    session.commit()
    session.refresh(state)
    return state
