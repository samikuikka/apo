"""Spend contract: no endpoint calls a model unless settings are enabled with a
key. Old runs before ``enabled_at`` are never included unless the caller
passes an explicit backfill scope.
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, BackgroundTasks, Body, Depends, HTTPException, Request, status
from sqlmodel import Session

from apo.db import get_session
from apo.models.db import FailureGroupingSettingsDB, FailureGroupingStateDB
from apo.models.schemas import (
    FailureGroupingGroup,
    FailureGroupingGroups,
    FailureGroupingPreview,
    FailureGroupingResolution,
    FailureGroupingRunSummary,
    FailureGroupingSettings,
    FailureGroupingState,
    RefreshFailureGroupingRequest,
    ResolveFailureGroupRequest,
    UpdateFailureGroupingSettingsRequest,
)
from apo.services.demo_workspace import require_project_not_demo
from apo.services.failure_grouping import (
    FailureGroupingError,
    RefreshAlreadyRunningError,
    RefreshScope,
    claim_refresh_slot,
    get_settings,
    get_state,
    preview_refresh,
    project_lock,
    refresh_groups,
    update_settings,
)
from apo.services.failure_grouping.types import as_dict, as_list
from apo.services.failure_grouping.visibility import (
    current_resolutions,
    reopen_group,
    resolve_group,
    resolve_runs,
    visible_result,
    window_cutoff,
)
from apo.services.project_memberships import authorize_project_request

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1", tags=["failure-grouping"])
SessionDep = Annotated[Session, Depends(get_session)]
RefreshBodyDep = Annotated[RefreshFailureGroupingRequest | None, Body()]


@router.get(
    "/projects/{project_id}/failure-grouping/settings",
    response_model=FailureGroupingSettings,
)
async def get_failure_grouping_settings(
    project_id: str,
    request: Request,
    session: SessionDep,
) -> FailureGroupingSettings:
    """Read failure-grouping settings; the key never leaves the server."""
    _ = authorize_project_request(request, session, project_id, minimum_role="viewer")
    return _settings_payload(get_settings(session, project_id))


@router.put(
    "/projects/{project_id}/failure-grouping/settings",
    response_model=FailureGroupingSettings,
)
async def put_failure_grouping_settings(
    project_id: str,
    body: UpdateFailureGroupingSettingsRequest,
    request: Request,
    session: SessionDep,
) -> FailureGroupingSettings:
    """Configure failure grouping. Enabling without a stored key is a 422."""
    require_project_not_demo(project_id)
    actor = authorize_project_request(
        request, session, project_id, minimum_role="member"
    )
    try:
        settings = update_settings(
            session,
            project_id,
            enabled=body.enabled,
            base_url=body.base_url,
            api_key=body.api_key,
            summary_model=body.summary_model,
            embedding_model=body.embedding_model,
            window_days=body.window_days,
            updated_by_user_id=actor.user_id if actor else None,
        )
    except FailureGroupingError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from exc
    return _settings_payload(settings)


@router.post(
    "/projects/{project_id}/failure-grouping/preview",
    response_model=FailureGroupingPreview,
)
async def preview_failure_grouping(
    project_id: str,
    request: Request,
    session: SessionDep,
    body: RefreshBodyDep = None,
) -> FailureGroupingPreview:
    """Dry-run scope count before spending tokens. Zero model calls."""
    _ = authorize_project_request(request, session, project_id, minimum_role="viewer")
    preview = preview_refresh(session, project_id, _scope_from_request(body))
    return FailureGroupingPreview(**preview)


@router.post(
    "/projects/{project_id}/failure-grouping/refresh",
    response_model=FailureGroupingState,
    status_code=status.HTTP_202_ACCEPTED,
)
async def refresh_failure_grouping(
    project_id: str,
    background_tasks: BackgroundTasks,
    request: Request,
    session: SessionDep,
    body: RefreshBodyDep = None,
) -> FailureGroupingState:
    """Refresh groups with the project's key over an optional scope. Poll GET."""
    require_project_not_demo(project_id)
    _ = authorize_project_request(request, session, project_id, minimum_role="member")
    settings = get_settings(session, project_id)
    if not settings.enabled or not settings.api_key:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "failure grouping is disabled or has no API key",
        )
    try:
        state = claim_refresh_slot(session, project_id)
    except RefreshAlreadyRunningError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc

    background_tasks.add_task(_run_refresh, project_id, _scope_from_request(body))
    return _state_payload(state, settings)


@router.get(
    "/projects/{project_id}/failure-grouping", response_model=FailureGroupingState
)
async def get_failure_grouping(
    project_id: str,
    request: Request,
    session: SessionDep,
) -> FailureGroupingState:
    """Read current grouping status plus the latest stored modes and outliers.

    Runs older than the project's window and runs of resolved groups are left out.
    """
    _ = authorize_project_request(request, session, project_id, minimum_role="viewer")
    return _state_payload(get_state(session, project_id), get_settings(session, project_id))


@router.post(
    "/projects/{project_id}/failure-grouping/resolutions",
    response_model=FailureGroupingState,
)
async def resolve_failure_group(
    project_id: str,
    body: ResolveFailureGroupRequest,
    request: Request,
    session: SessionDep,
) -> FailureGroupingState:
    """Resolve a group, or single runs by id: they leave the map; zero model calls."""
    require_project_not_demo(project_id)
    actor = authorize_project_request(request, session, project_id, minimum_role="member")
    # No project lock: a refresh writes only the result columns, never the resolutions.
    settings = get_settings(session, project_id)
    resolved_by = actor.user_id if actor else None
    try:
        state = (
            resolve_runs(session, project_id, body.run_ids or [], resolved_by)
            if body.group_name is None
            else resolve_group(session, project_id, body.group_name, body.run_ids, resolved_by)
        )
    except FailureGroupingError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc
    return _state_payload(state, settings)


@router.delete(
    "/projects/{project_id}/failure-grouping/resolutions/{resolution_id}",
    response_model=FailureGroupingState,
)
async def reopen_failure_group(
    project_id: str,
    resolution_id: str,
    request: Request,
    session: SessionDep,
) -> FailureGroupingState:
    """Undo a resolution: its runs return to the map."""
    require_project_not_demo(project_id)
    _ = authorize_project_request(request, session, project_id, minimum_role="member")
    settings = get_settings(session, project_id)
    try:
        state = reopen_group(session, project_id, resolution_id)
    except FailureGroupingError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc
    return _state_payload(state, settings)


def _run_refresh(project_id: str, scope: RefreshScope | None = None) -> None:
    """Background body: its own session; failures land on the state row.

    The engine import is call-time so tests can swap ``apo.db.engine`` for
    their in-memory one.
    """
    from apo.db import engine

    with project_lock(project_id):
        with Session(engine) as session:
            try:
                _ = refresh_groups(session, project_id, scope=scope)
            except Exception as exc:
                session.rollback()
                if not isinstance(exc, FailureGroupingError):
                    logger.exception(
                        "Unexpected failure-grouping refresh error for project=%s",
                        project_id,
                    )
                state = get_state(session, project_id)
                state.status = "error"
                state.error = str(exc) or exc.__class__.__name__
                session.add(state)
                session.commit()


def _settings_payload(settings: FailureGroupingSettingsDB) -> FailureGroupingSettings:
    return FailureGroupingSettings(
        project=settings.project,
        enabled=settings.enabled,
        enabled_at=settings.enabled_at.isoformat() if settings.enabled_at else None,
        base_url=settings.base_url,
        summary_model=settings.summary_model,
        embedding_model=settings.embedding_model,
        window_days=settings.window_days,
        has_key=bool(settings.api_key),
    )


def _scope_from_request(body: RefreshFailureGroupingRequest | None) -> RefreshScope:
    if body is None:
        return RefreshScope()
    return RefreshScope(
        since=body.since,
        last=body.last,
        batch_id=body.batch_id,
        run_ids=tuple(body.run_ids) if body.run_ids else (),
        limit=body.limit,
    )


def _state_payload(
    state: FailureGroupingStateDB, settings: FailureGroupingSettingsDB
) -> FailureGroupingState:
    resolved = current_resolutions(state, window_cutoff(settings))
    return FailureGroupingState(
        project=state.project,
        status=state.status,
        error=state.error,
        refreshed_at=state.refreshed_at.isoformat() if state.refreshed_at else None,
        result=_result_payload(state, settings, resolved),
        resolutions=[
            parsed for item in reversed(resolved) if (parsed := _parse_resolution(item))
        ],
    )


def _parse_resolution(item: dict[str, object]) -> FailureGroupingResolution | None:
    resolution_id, resolved_at = item.get("id"), item.get("resolved_at")
    if not isinstance(resolution_id, str) or not isinstance(resolved_at, str):
        return None
    return FailureGroupingResolution(
        id=resolution_id,
        name=str(item.get("name", "")),
        description=str(item.get("description", "")),
        run_count=len(as_list(item.get("run_ids")) or []),
        resolved_at=resolved_at,
        resolved_by=_opt_str(item.get("resolved_by")),
    )


def _result_payload(
    state: FailureGroupingStateDB,
    settings: FailureGroupingSettingsDB,
    resolved: list[dict[str, object]],
) -> FailureGroupingGroups | None:
    stored = state.groups_json or {}
    if not stored:
        return None
    raw = visible_result(stored, window_cutoff(settings), resolved)
    raw_threshold = raw.get("threshold")
    threshold = (
        float(raw_threshold)
        if not isinstance(raw_threshold, bool) and isinstance(raw_threshold, (int, float))
        else None
    )
    raw_groups = as_list(raw.get("groups")) or []
    groups = [
        parsed
        for item in raw_groups
        if (parsed := _parse_group(item)) is not None
    ]
    raw_outliers = as_list(raw.get("outliers")) or []
    outliers = [value for value in raw_outliers if isinstance(value, str)]
    raw_outlier_runs = as_list(raw.get("outlier_runs")) or []
    outlier_runs = [
        parsed
        for item in raw_outlier_runs
        if (parsed := _parse_run_summary(item)) is not None
    ]
    return FailureGroupingGroups(
        model=str(raw.get("model", "")),
        embedding_model=str(raw.get("embedding_model", "")),
        threshold=threshold,
        groups=groups,
        outliers=outliers,
        outlier_runs=outlier_runs,
    )


def _parse_group(raw: object) -> FailureGroupingGroup | None:
    obj = as_dict(raw)
    if obj is None:
        return None
    raw_runs = as_list(obj.get("runs")) or []
    runs = [
        parsed
        for item in raw_runs
        if (parsed := _parse_run_summary(item)) is not None
    ]
    raw_size = obj.get("size")
    size = (
        raw_size
        if not isinstance(raw_size, bool) and isinstance(raw_size, int)
        else len(runs)
    )
    return FailureGroupingGroup(
        name=str(obj.get("name", "")),
        description=str(obj.get("description", "")),
        size=size,
        runs=runs,
        resolved_at=_opt_str(obj.get("resolved_at")),
    )


def _parse_run_summary(raw: object) -> FailureGroupingRunSummary | None:
    obj = as_dict(raw)
    if obj is None:
        return None
    run_id = obj.get("run_id")
    if not isinstance(run_id, str) or not run_id:
        return None
    return FailureGroupingRunSummary(
        run_id=run_id,
        task_id=str(obj.get("task_id", "")),
        summary=str(obj.get("summary", "")),
        status=_opt_str(obj.get("status")),
        started_at=_opt_str(obj.get("started_at")),
        completed_at=_opt_str(obj.get("completed_at")),
        failed_check_count=_opt_int(obj.get("failed_check_count")),
        total_check_count=_opt_int(obj.get("total_check_count")),
        configured_model=_opt_str(obj.get("configured_model")),
    )


def _opt_str(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _opt_int(value: object) -> int | None:
    return value if not isinstance(value, bool) and isinstance(value, int) else None
