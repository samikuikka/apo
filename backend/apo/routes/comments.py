"""
Comment management API for traces and observations.

Supports creating, listing, deleting comments, and toggling emoji reactions.
"""

# pyright: reportCallInDefaultInitializer=false, reportUnknownMemberType=false, reportUnknownArgumentType=false, reportAttributeAccessIssue=false, reportUnknownVariableType=false

import uuid
from collections.abc import Sequence

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlmodel import Session, select, func, col

from ..db import get_session
from ..models.db import CommentDB, CommentReactionDB, LoggedCallDB, RunDB
from ..services.demo_workspace import require_project_not_demo
from ..services.project_memberships import (
    DEMO_PROJECT_ID,
    authorize_project_request,
    first_authorized_candidate_project,
    readable_project_ids_for_request,
)

router = APIRouter(prefix="/api/v1", tags=["comments"])


@router.get("/comments")
async def list_comments(
    request: Request,
    object_id: str = Query(...),
    object_type: str = Query(...),
    session: Session = Depends(get_session),
) -> list[dict[str, object]]:
    """List all comments for a given object (trace or observation)."""
    # Scope by readable Projects so cross-Project object IDs
    # do not leak comments from a Project the caller cannot read.
    readable = readable_project_ids_for_request(request, session)
    query = (
        select(CommentDB)
        .where(CommentDB.object_id == object_id)
        .where(CommentDB.object_type == object_type)
    )
    if readable is not None:
        query = query.where(col(CommentDB.project_id).in_(readable))
    comments = session.exec(
        query.order_by(CommentDB.created_at.asc())  # type: ignore[union-attr]
    ).all()

    result: list[dict[str, object]] = []
    for c in comments:
        reactions = session.exec(
            select(CommentReactionDB).where(
                CommentReactionDB.comment_id == c.id
            )
        ).all()
        result.append(_comment_to_dict(c, list(reactions)))
    return result


@router.post("/comments", status_code=201)
async def create_comment(
    request: Request,
    body: dict[str, object],
    session: Session = Depends(get_session),
) -> dict[str, object]:
    """Create a new comment on a trace or observation."""
    object_id = body.get("object_id")
    object_type = body.get("object_type")
    content = body.get("content")

    if not object_id or not object_type or not content:
        raise HTTPException(
            status_code=400,
            detail="object_id, object_type, and content are required",
        )

    if not isinstance(content, str) or not content.strip():
        raise HTTPException(status_code=400, detail="content must not be empty")

    # The Project comes from the target's durable ownership, never from
    # the body's ``project_id``: the body value cannot authorize and
    # cannot re-home the comment into another Project.
    target_project = first_authorized_candidate_project(
        request,
        session,
        _comment_target_projects(session, str(object_type), str(object_id)),
        not_found_detail=(
            "Trace not found" if object_type == "trace" else "Observation not found"
        ),
    )
    require_project_not_demo(target_project)

    mentioned = body.get("mentioned_user_ids")

    # Inline-comment selection anchor (all optional; absent for whole-object
    # comments). These are stored verbatim — the frontend computes them.
    selection_field = body.get("selection_field")
    selection_path = body.get("selection_path")
    selection_range_start = body.get("selection_range_start")
    selection_range_end = body.get("selection_range_end")
    selected_text = body.get("selected_text")

    # Authorship is server-derived; the body's author fields are honored
    # only in open-dev mode where there is no authenticated identity.
    state_user_id: object = getattr(request.state, "user_id", None)
    author_id = (
        str(state_user_id)
        if state_user_id
        else (str(body.get("author_id", "")) or None)
    )
    author_name = (
        None if state_user_id else (str(body.get("author_name", "")) or None)
    )

    has_selection = bool(selection_field and selection_path)
    comment = CommentDB(
        id=str(uuid.uuid4()),
        project_id=target_project,
        object_id=str(object_id),
        object_type=str(object_type),
        content=content.strip(),
        author_id=author_id,
        author_name=author_name,
        parent_comment_id=str(body.get("parent_comment_id", "")) or None,
        mentioned_user_ids=mentioned if isinstance(mentioned, list) else None,  # type: ignore[arg-type]
        selection_field=str(selection_field) if has_selection else None,
        selection_path=selection_path if isinstance(selection_path, list) else None,  # type: ignore[arg-type]
        selection_range_start=selection_range_start  # type: ignore[arg-type]
        if isinstance(selection_range_start, list)
        else None,
        selection_range_end=selection_range_end  # type: ignore[arg-type]
        if isinstance(selection_range_end, list)
        else None,
        selected_text=str(selected_text) if has_selection else None,
    )
    session.add(comment)
    session.commit()
    session.refresh(comment)
    return _comment_to_dict(comment, [])


@router.delete("/comments/{comment_id}", status_code=204)
async def delete_comment(
    request: Request,
    comment_id: str,
    session: Session = Depends(get_session),
) -> None:
    """Delete a comment by ID. Only the author or a project admin may delete."""
    comment = session.exec(
        select(CommentDB).where(CommentDB.id == comment_id)
    ).first()
    if not comment:
        raise HTTPException(status_code=404, detail="Comment not found")

    # Enforce membership on the comment's derived Project.
    try:
        membership = authorize_project_request(request, session, comment.project_id)
    except HTTPException as exc:
        if exc.status_code == 403:
            raise HTTPException(status_code=404, detail="Comment not found") from exc
        raise

    require_project_not_demo(comment.project_id)

    # Author/admin deletion policy. A plain member may
    # not delete another member's comment. Legacy rows without an author
    # and open-dev requests (no authenticated identity) stay permissive.
    request_user_id = getattr(request.state, "user_id", None)
    is_admin = membership.role in ("admin", "owner")
    if (
        comment.author_id
        and request_user_id
        and comment.author_id != request_user_id
        and not is_admin
    ):
        raise HTTPException(
            status_code=403,
            detail="Only the author or a project admin can delete this comment",
        )

    reactions = session.exec(
        select(CommentReactionDB).where(
            CommentReactionDB.comment_id == comment_id
        )
    ).all()
    for r in reactions:
        session.delete(r)
    # Flush the reaction deletes before removing the comment row. Without
    # this SQLAlchemy's unit-of-work may issue the comment DELETE first and
    # trip PRAGMA foreign_keys=ON (CommentReactionDB.comment_id FKs comments.id).
    session.flush()
    session.delete(comment)
    session.commit()


@router.post("/comments/{comment_id}/reactions")
async def toggle_reaction(
    request: Request,
    comment_id: str,
    body: dict[str, object],
    session: Session = Depends(get_session),
) -> dict[str, object]:
    """Toggle an emoji reaction on a comment. If exists, remove it. If not, add it."""
    comment = session.exec(
        select(CommentDB).where(CommentDB.id == comment_id)
    ).first()
    if not comment:
        raise HTTPException(status_code=404, detail="Comment not found")

    # Enforce membership on the comment's derived Project.
    try:
        _ = authorize_project_request(request, session, comment.project_id)
    except HTTPException as exc:
        if exc.status_code == 403:
            raise HTTPException(status_code=404, detail="Comment not found") from exc
        raise

    require_project_not_demo(comment.project_id)

    emoji = body.get("emoji")
    user_id = body.get("user_id")
    if not emoji or not user_id:
        raise HTTPException(
            status_code=400, detail="emoji and user_id are required"
        )

    existing = session.exec(
        select(CommentReactionDB).where(
            CommentReactionDB.comment_id == comment_id,
            CommentReactionDB.emoji == str(emoji),
            CommentReactionDB.user_id == str(user_id),
        )
    ).first()

    if existing:
        session.delete(existing)
    else:
        session.add(
            CommentReactionDB(
                comment_id=comment_id,
                emoji=str(emoji),
                user_id=str(user_id),
            )
        )

    session.commit()

    all_reactions = session.exec(
        select(CommentReactionDB).where(
            CommentReactionDB.comment_id == comment_id
        )
    ).all()
    return _comment_to_dict(comment, list(all_reactions))


@router.get("/comments/counts")
async def get_comment_counts(
    request: Request,
    object_ids: str = Query(..., description="Comma-separated object IDs"),
    object_type: str = Query(...),
    session: Session = Depends(get_session),
) -> dict[str, int]:
    """Get comment counts for multiple objects at once."""
    ids = [oid.strip() for oid in object_ids.split(",") if oid.strip()]
    if not ids:
        return {}

    # Scope by readable Projects.
    query = (
        select(CommentDB.object_id, func.count())
        .where(CommentDB.object_id.in_(ids))  # type: ignore[union-attr]
        .where(CommentDB.object_type == object_type)
    )
    readable = readable_project_ids_for_request(request, session)
    if readable is not None:
        query = query.where(col(CommentDB.project_id).in_(readable))
    rows = session.exec(query.group_by(CommentDB.object_id)).all()

    counts = {oid: 0 for oid in ids}
    for row in rows:
        counts[row[0]] = row[1]
    return counts


def _comment_to_dict(
    comment: CommentDB, reactions: Sequence[CommentReactionDB]
) -> dict[str, object]:
    """Convert a CommentDB row to a JSON-serializable dict."""
    emoji_groups: dict[str, list[str]] = {}
    for r in reactions:
        if r.emoji not in emoji_groups:
            emoji_groups[r.emoji] = []
        emoji_groups[r.emoji].append(r.user_id)

    return {
        "id": comment.id,
        "project_id": comment.project_id,
        "object_id": comment.object_id,
        "object_type": comment.object_type,
        "content": comment.content,
        "author_id": comment.author_id,
        "author_name": comment.author_name,
        "parent_comment_id": comment.parent_comment_id,
        "mentioned_user_ids": comment.mentioned_user_ids,
        "selection_field": comment.selection_field,
        "selection_path": comment.selection_path,
        "selection_range_start": comment.selection_range_start,
        "selection_range_end": comment.selection_range_end,
        "selected_text": comment.selected_text,
        "reactions": [
            {"emoji": emoji, "user_ids": uids}
            for emoji, uids in emoji_groups.items()
        ],
        "created_at": comment.created_at.isoformat() if comment.created_at else None,
        "updated_at": comment.updated_at.isoformat() if comment.updated_at else None,
    }


def _comment_target_projects(
    session: Session, object_type: str, object_id: str
) -> list[str]:
    """Projects that own the comment target's durable row.

    The body's ``project_id`` is never authority. A
    ``trace`` comment resolves through ``RunDB``; an ``observation``
    comment through ``LoggedCallDB``. Trace and observation ids can be
    projected by several Projects, so every owner is a candidate and the
    route authorizes against each; unknown types are denied (400), a
    target no owner authorizes is denied (404): fail closed rather than
    guessing a Project.

    The demo project is never a candidate: it authorizes everyone as a
    viewer, so it would win every id collision while the write then dies
    on the demo guard below.
    """
    if object_type == "trace":
        owners = session.exec(
            select(RunDB.project).where(RunDB.id == object_id)
        ).all()
    elif object_type == "observation":
        owners = session.exec(
            select(LoggedCallDB.project).where(LoggedCallDB.id == object_id)
        ).all()
    else:
        raise HTTPException(
            status_code=400, detail="object_type must be 'trace' or 'observation'"
        )
    return [p for p in dict.fromkeys(owners) if p != DEMO_PROJECT_ID]
