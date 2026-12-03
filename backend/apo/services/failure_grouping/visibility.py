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

from sqlmodel import Session, col, select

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
        if (at := _parse_time(run.get(key))) is not None:
            return at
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

    Resolved runs stay stored in their group, so a group holding runs of a
    resolution that also shows a run finished after it carries that resolution's
    ``resolved_at``: it failed again since.
    """
    resolved_at_by_run: dict[str, datetime] = {}
    for item in resolved_items:
        at = _parse_time(item.get("resolved_at"))
        for run_id in as_list(item.get("run_ids")) or []:
            if isinstance(run_id, str) and at is not None:
                resolved_at_by_run[run_id] = max(at, resolved_at_by_run.get(run_id, at))
    resolved = {
        run_id
        for item in resolved_items
        for run_id in as_list(item.get("run_ids")) or []
        if isinstance(run_id, str)
    }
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
        if not runs:
            continue
        shown: dict[str, object] = {**group, "runs": runs, "size": len(runs)}
        latest_run = max((at for run in runs if (at := run_time(run)) is not None), default=None)
        own_resolutions = [
            at
            for value in as_list(group.get("runs")) or []
            if (run := as_dict(value)) is not None
            and isinstance(run_id := run.get("run_id"), str)
            and (at := resolved_at_by_run.get(run_id)) is not None
        ]
        if latest_run is not None:
            earlier = [at for at in own_resolutions if at < latest_run]
            if earlier:
                shown["resolved_at"] = max(earlier).isoformat()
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


def current_resolutions(
    state: FailureGroupingStateDB, cutoff: datetime | None
) -> list[dict[str, object]]:
    """Resolutions still inside the window, for display. All of them stay stored,
    so widening the window later never brings resolved runs back."""
    return [
        item
        for item in resolutions(state)
        if cutoff is None or (at := _parse_time(item.get("resolved_at"))) is None or at >= cutoff
    ]


def resolve_group(
    session: Session,
    project: str,
    group_name: str,
    run_ids: list[str] | None,
    resolved_by: str | None,
) -> FailureGroupingStateDB:
    """Resolve the open runs of the groups named ``group_name``.

    Names can repeat, so the dashboard sends the run ids of the group it shows
    and only those are resolved; without them every open run under the name is.
    """
    state = _locked_state(session, project)
    named = [group for group in _stored_groups(state) if group.get("name") == group_name]
    if not named:
        raise FailureGroupingError(f"no failure group named {group_name!r}")
    already = resolved_run_ids(state)
    wanted = set(run_ids) if run_ids is not None else None
    open_ids: list[str] = []
    description = ""
    for group in named:
        found = _open_run_ids(group.get("runs"), wanted, already)
        if found and not open_ids:
            description = str(group.get("description", ""))
        open_ids.extend(found)
    if not open_ids:
        raise FailureGroupingError(f"failure group {group_name!r} has no open runs")
    return _record_resolution(session, state, open_ids, group_name, description, resolved_by)


def resolve_runs(
    session: Session, project: str, run_ids: list[str], resolved_by: str | None
) -> FailureGroupingStateDB:
    """Resolve the given runs wherever they are stored, in a group or unmatched.

    A resolution made this way is named after the one group its runs came
    from, so it reads like any other in the resolved list. Runs from several
    places, or only unmatched ones, get a plain label instead.
    """
    state = _locked_state(session, project)
    result = state.groups_json or {}
    already = resolved_run_ids(state)
    wanted = set(run_ids)
    found_in: dict[str, tuple[str, str]] = {}
    for group in _stored_groups(state):
        label = (str(group.get("name", "")), str(group.get("description", "")))
        for run_id in _open_run_ids(group.get("runs"), wanted, already):
            found_in[run_id] = label
    for run_id in _str_ids(result.get("outliers")):
        if run_id not in already and run_id in wanted:
            found_in[run_id] = UNMATCHED_RUNS
    if not found_in:
        raise FailureGroupingError("none of the given runs are open")
    labels = set(found_in.values())
    name, description = next(iter(labels)) if len(labels) == 1 else SELECTED_RUNS
    return _record_resolution(session, state, list(found_in), name, description, resolved_by)


def reopen_group(session: Session, project: str, resolution_id: str) -> FailureGroupingStateDB:
    """Undo a resolution: its runs return to the result they are still stored in."""
    state = _locked_state(session, project)
    stored = resolutions(state)
    kept = [item for item in stored if item.get("id") != resolution_id]
    if len(kept) == len(stored):
        raise FailureGroupingError(f"no resolution {resolution_id!r}")
    return _store_resolutions(session, state, kept)


def _locked_state(session: Session, project: str) -> FailureGroupingStateDB:
    # Row lock so two resolves on different workers cannot drop each other's entry.
    state = session.exec(
        select(FailureGroupingStateDB)
        .where(col(FailureGroupingStateDB.project) == project)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).first()
    if state is None:
        raise FailureGroupingError("this project has no failure groups yet")
    return state


def _stored_groups(state: FailureGroupingStateDB) -> list[dict[str, object]]:
    return [
        group
        for item in as_list((state.groups_json or {}).get("groups")) or []
        if (group := as_dict(item)) is not None
    ]


def _open_run_ids(runs: object, wanted: set[str] | None, already: set[str]) -> list[str]:
    """Ids of stored runs that are not resolved yet and, when given, are wanted."""
    return [
        run_id
        for value in as_list(runs) or []
        if (run := as_dict(value)) is not None
        and isinstance(run_id := run.get("run_id"), str)
        and run_id not in already
        and (wanted is None or run_id in wanted)
    ]


def _str_ids(raw: object) -> list[str]:
    return [run_id for run_id in as_list(raw) or [] if isinstance(run_id, str)]


def _record_resolution(
    session: Session,
    state: FailureGroupingStateDB,
    run_ids: list[str],
    name: str,
    description: str,
    resolved_by: str | None,
) -> FailureGroupingStateDB:
    entry: dict[str, object] = {
        "id": f"res_{secrets.token_hex(6)}",
        "name": name,
        "description": description,
        "run_ids": list[object](run_ids),
        "resolved_at": datetime.now(timezone.utc).isoformat(),
        "resolved_by": resolved_by,
    }
    return _store_resolutions(session, state, [*resolutions(state), entry])


def _store_resolutions(
    session: Session, state: FailureGroupingStateDB, items: list[dict[str, object]]
) -> FailureGroupingStateDB:
    state.resolutions_json = list[JsonValue](items)
    session.add(state)
    session.commit()
    session.refresh(state)
    return state


def _parse_time(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return as_utc(datetime.fromisoformat(value))
    except ValueError:
        return None


# Name and description for a resolution that cannot take them from one group.
UNMATCHED_RUNS = ("Unmatched runs", "")
SELECTED_RUNS = ("Selected runs", "")
