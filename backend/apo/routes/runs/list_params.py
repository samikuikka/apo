# pyright: reportAny=false, reportCallInDefaultInitializer=false, reportExplicitAny=false

"""The run list's filter query parameters, parsed once for every route that
answers about that list: the list itself and a trace's neighbours in it."""

from fastapi import Depends, HTTPException, Query, Request
from sqlmodel import Session

from ...db import get_session
from ...services.filters import split_csv_param
from ...services.project_memberships import (
    enforce_project_read_from_request,
    list_readable_projects_from_request,
)
from ...services.run_labels import parse_label_filters
from ...services.trace_search import SpanFilterError, parse_span_filter
from .list_query import RunListFilters


def run_list_filters(
    http_request: Request,
    project: str | None = None,
    flow_name: str | None = Query(None, description="Comma-separated flow_name list"),
    task_id: str | None = Query(None, description="Comma-separated task id list"),
    environment: str | None = Query(None, description="Comma-separated environment list"),
    label: list[str] | None = Query(
        None,
        description="Run label filter `<key>:<id>`, repeatable: OR within a key, AND across keys; matches the trace's parent run's batch labels",
    ),
    session_id: str | None = Query(None, description="Comma-separated session ID list"),
    user_id: str | None = Query(None, description="Comma-separated user ID list"),
    tags: str | None = Query(None, description="Comma-separated tag list"),
    models: str | None = Query(None, description="Comma-separated model list"),
    providers: str | None = Query(None, description="Comma-separated serving provider/route list (matches gen_ai.provider.name or apo.llm.route)"),
    metric_name: str | None = Query(None, description="Filter by metric name"),
    min_score: float | None = Query(None, description="Minimum metric score"),
    max_score: float | None = Query(None, description="Maximum metric score"),
    search: str | None = Query(None, description="Search by run_id or external_id"),
    service: str | None = Query(None, description="Filter traces by service (any span's resource service.name)"),
    operation: str | None = Query(None, description="Filter traces by span name (exact)"),
    span_text: str | None = Query(None, description="Free text over span names and span attributes (case-insensitive, ASCII)"),
    span_filter: str | None = Query(None, description="JSON array of span predicates: [{\"field\": \"attribute:<key>\", \"op\": \"eq|neq|in|not_in|contains|not_contains|starts_with|ends_with|gt|gte|lt|lte|exists|not_exists\", \"value\": ...}]"),
    min_duration_ms: float | None = None,
    max_duration_ms: float | None = None,
    created_after: str | None = Query(None, description="ISO 8601 datetime"),
    created_before: str | None = Query(None, description="ISO 8601 datetime"),
    status: str | None = Query(None, description="Comma-separated status list: success, warning, error"),
    bookmarked: bool | None = Query(None, description="Filter bookmarked traces"),
    session: Session = Depends(get_session),
) -> RunListFilters:
    # Auth: pin to one project (membership-checked) or restrict to the caller's
    # readable projects. Dev/open mode (no user_id) stays unscoped.
    if project:
        _ = enforce_project_read_from_request(http_request, session, project)
        allowed_projects: list[str] | None = None
    else:
        allowed_projects = list_readable_projects_from_request(http_request, session)

    try:
        span_predicates = parse_span_filter(span_filter)
    except SpanFilterError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    # A malformed label 422s rather than silently matching nothing (same rule
    # as the agent task run lists).
    try:
        labels = parse_label_filters(label or [])
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error

    return RunListFilters(
        project=project,
        allowed_projects=allowed_projects,
        flow_names=split_csv_param(flow_name),
        task_ids=split_csv_param(task_id),
        environments=split_csv_param(environment),
        labels=labels,
        session_ids=split_csv_param(session_id),
        user_ids=split_csv_param(user_id),
        models=split_csv_param(models),
        providers=split_csv_param(providers),
        tags=tags,
        search=search,
        service=service,
        operation=operation,
        span_text=span_text,
        span_predicates=span_predicates,
        metric_name=metric_name,
        min_score=min_score,
        max_score=max_score,
        min_duration_ms=min_duration_ms,
        max_duration_ms=max_duration_ms,
        created_after=created_after,
        created_before=created_before,
        status_values=split_csv_param(status),
        bookmarked=bookmarked,
    )
