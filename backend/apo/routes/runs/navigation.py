# pyright: reportAny=false, reportCallInDefaultInitializer=false, reportDeprecated=false, reportExplicitAny=false

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel
from sqlmodel import Session, col, select

from ...db import get_session
from ...models import RunDB
from ...services.project_memberships import enforce_project_read_from_request
from .list_params import run_list_filters
from .list_query import RunListFilters, adjacent_run_ids

router = APIRouter(prefix="/v1/runs", tags=["runs"])


class AdjacentRuns(BaseModel):
    prev_id: str | None
    next_id: str | None


@router.get("/{run_id}/adjacent", response_model=AdjacentRuns)
def get_adjacent_runs(
    run_id: str,
    http_request: Request,
    filters: RunListFilters = Depends(run_list_filters),
    sort_by: str | None = Query(None, description="Sort field: created_at, duration_ms, call_count"),
    sort_order: str | None = Query("desc", description="Sort direction: asc or desc"),
    session: Session = Depends(get_session),
) -> AdjacentRuns:
    """The runs directly above (``prev_id``) and below (``next_id``) this one
    in the run list that the same filter and sort parameters produce."""
    # Neighbours are always within one project: don't let a caller page
    # through another project's runs by passing its ``project``.
    if filters.project is None:
        filters.project = "default"
        _ = enforce_project_read_from_request(http_request, session, "default")
    run = session.exec(
        select(RunDB).where(
            RunDB.id == run_id, col(RunDB.project) == filters.project
        )
    ).first()
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")

    prev_id, next_id = adjacent_run_ids(session, filters, sort_by, sort_order, run)
    return AdjacentRuns(prev_id=prev_id, next_id=next_id)
