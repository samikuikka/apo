"""Routes: Failure Grouping.

- ``GET /v1/projects/{project_id}/failure-grouping/settings``: settings with
  ``has_key`` instead of the key, plus ``enabled_at``. Project viewers.
- ``PUT /v1/projects/{project_id}/failure-grouping/settings``: configure and
  enable/disable. Project members. Enabling without a stored key is a 422.
- ``POST /v1/projects/{project_id}/failure-grouping/preview``: dry-run scope
  count (0 model calls) before running a backfill or refresh. Project viewers.
- ``POST /v1/projects/{project_id}/failure-grouping/refresh``: run the
  pipeline with the project's key over an optional backfill scope (``since``,
  ``last``, ``batch_id``, ``run_ids``, bounded by ``limit``). Executes in the
  background (202 + state). Project members. 422 while disabled or keyless,
  409 while running.
- ``GET /v1/projects/{project_id}/failure-grouping``: status plus the latest
  groups. Project viewers.

Spend contract: no endpoint calls a model unless settings are enabled with a
key. Old runs before ``enabled_at`` are never included unless the caller
passes an explicit backfill scope.
"""

# pyright: reportAny=false, reportExplicitAny=false, reportUnknownArgumentType=false, reportUnknownVariableType=false, reportUnknownMemberType=false

from __future__ import annotations

from typing import Annotated, cast

from fastapi import APIRouter, BackgroundTasks, Body, Depends, HTTPException, Request, status
from sqlmodel import Session

from apo.db import get_session
from apo.models.db import FailureGroupingSettingsDB, FailureGroupingStateDB
from apo.models.schemas import (
    FailureGroupingGroups,
    FailureGroupingPreview,
    FailureGroupingSettings,
    FailureGroupingState,
    JsonMap,
    RefreshFailureGroupingRequest,
    UpdateFailureGroupingSettingsRequest,
)
from apo.services.failure_grouping import (
    FailureGroupingError,
    RefreshScope,
    get_settings,
    get_state,
    preview_refresh,
    project_lock,
    refresh_groups,
    update_settings,
)
from apo.services.project_memberships import authorize_project_request

router = APIRouter(prefix="/v1", tags=["failure-grouping"])
SessionDep = Annotated[Session, Depends(get_session)]
RefreshBodyDep = Annotated[RefreshFailureGroupingRequest | None, Body()]


def _settings_payload(settings: FailureGroupingSettingsDB) -> FailureGroupingSettings:
    return FailureGroupingSettings(
        project=settings.project,
        enabled=settings.enabled,
        enabled_at=settings.enabled_at.isoformat() if settings.enabled_at else None,
        base_url=settings.base_url,
        summary_model=settings.summary_model,
        embedding_model=settings.embedding_model,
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


def _state_payload(state: FailureGroupingStateDB) -> FailureGroupingState:
    return FailureGroupingState(
        project=state.project,
        status=state.status,
        error=state.error,
        refreshed_at=state.refreshed_at.isoformat() if state.refreshed_at else None,
        result=_result_payload(state),
    )


@router.get("/projects/{project_id}/failure-grouping/settings", response_model=FailureGroupingSettings)
async def get_failure_grouping_settings(
    project_id: str,
    request: Request,
    session: SessionDep,
) -> FailureGroupingSettings:
    """Read failure-grouping settings; the key never leaves the server."""
    _ = authorize_project_request(request, session, project_id, minimum_role="viewer")
    return _settings_payload(get_settings(session, project_id))


@router.put("/projects/{project_id}/failure-grouping/settings", response_model=FailureGroupingSettings)
async def put_failure_grouping_settings(
    project_id: str,
    body: UpdateFailureGroupingSettingsRequest,
    request: Request,
    session: SessionDep,
) -> FailureGroupingSettings:
    """Configure failure grouping. Enabling without a stored key is a 422."""
    actor = authorize_project_request(request, session, project_id, minimum_role="member")
    try:
        settings = update_settings(
            session,
            project_id,
            enabled=body.enabled,
            base_url=body.base_url,
            api_key=body.api_key,
            summary_model=body.summary_model,
            embedding_model=body.embedding_model,
            updated_by_user_id=actor.user_id if actor else None,
        )
    except FailureGroupingError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from exc
    return _settings_payload(settings)


@router.post("/projects/{project_id}/failure-grouping/preview", response_model=FailureGroupingPreview)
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


@router.post("/projects/{project_id}/failure-grouping/refresh", response_model=FailureGroupingState,
             status_code=status.HTTP_202_ACCEPTED)
async def refresh_failure_grouping(
    project_id: str,
    background_tasks: BackgroundTasks,
    request: Request,
    session: SessionDep,
    body: RefreshBodyDep = None,
) -> FailureGroupingState:
    """Refresh groups with the project's key over an optional scope. Poll GET."""
    _ = authorize_project_request(request, session, project_id, minimum_role="member")
    settings = get_settings(session, project_id)
    if not settings.enabled or not settings.api_key:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "failure grouping is disabled or has no API key",
        )
    state = get_state(session, project_id)
    if state.status == "running":
        raise HTTPException(status.HTTP_409_CONFLICT, "a refresh is already running")
    state.status = "running"
    state.error = None
    session.add(state)
    session.commit()

    background_tasks.add_task(_run_refresh, project_id, _scope_from_request(body))
    return _state_payload(state)


@router.get("/projects/{project_id}/failure-grouping", response_model=FailureGroupingState)
async def get_failure_grouping(
    project_id: str,
    request: Request,
    session: SessionDep,
) -> FailureGroupingState:
    """Status plus the latest groups (empty until the first refresh)."""
    _ = authorize_project_request(request, session, project_id, minimum_role="viewer")
    return _state_payload(get_state(session, project_id))


def _run_refresh(project_id: str, scope: RefreshScope | None = None) -> None:
    """Background body: its own session; failures land on the state row.

    The engine import is call-time so tests can swap ``apo.db.engine`` for
    their in-memory one.
    """
    from apo.db import engine

    with project_lock(project_id):
        with Session(engine) as session:
            state = get_state(session, project_id)
            try:
                _ = refresh_groups(session, project_id, scope=scope)
            except FailureGroupingError as exc:
                state.status = "error"
                state.error = str(exc)
                session.add(state)
                session.commit()


def _result_payload(state: FailureGroupingStateDB) -> FailureGroupingGroups | None:
    groups = state.groups_json or {}
    if state.status != "ready" or not groups:
        return None
    raw_threshold = groups.get("threshold", 0.0)
    raw_groups = groups.get("groups", [])
    raw_outliers = groups.get("outliers", [])
    return FailureGroupingGroups(
        model=str(groups.get("model", "")),
        embedding_model=str(groups.get("embedding_model", "")),
        threshold=raw_threshold if isinstance(raw_threshold, (int, float)) else 0.0,
        groups=cast(
            "list[JsonMap]",
            [g for g in raw_groups if isinstance(g, dict)] if isinstance(raw_groups, list) else [],
        ),
        outliers=(
            [value for value in raw_outliers if isinstance(value, str)]
            if isinstance(raw_outliers, list)
            else []
        ),
    )
