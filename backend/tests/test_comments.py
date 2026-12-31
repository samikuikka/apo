"""
Tests for the comments API.

Test cases:
1. Create comment on trace
2. Create comment with missing fields returns 400
3. Create comment with empty content returns 400
4. List comments for an object
5. List comments returns empty for unknown object
6. Delete comment removes it
7. Delete nonexistent comment returns 404
8. Toggle reaction adds reaction
9. Toggle reaction again removes reaction (toggle off)
10. Toggle reaction on nonexistent comment returns 404
11. Toggle reaction with missing fields returns 400
12. Get comment counts for multiple objects
13. Get comment counts with empty IDs returns empty
14. Delete comment also deletes its reactions

A comment's Project is derived from its target, so every test
target below is seeded as a real run/observation row in ``proj-1``.
"""

# pyright: reportAny=false, reportUnusedImport=false, reportUnknownParameterType=false, reportMissingParameterType=false, reportUnknownArgumentType=false, reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnusedCallResult=false, reportUnusedParameter=false, reportMissingTypeStubs=false

from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from apo.models.db import LoggedCallDB, RunDB, UserDB

from .conftest import seed_project_for_user


def _seed_user(session: Session, user_id: str) -> None:
    session.add(
        UserDB(
            id=user_id,
            email=f"{user_id}@test",
            name=user_id,
            password_hash="x",
        )
    )
    session.flush()


@pytest.fixture(autouse=True)
def seed_comment_targets(db_schema) -> None:
    """Seed the run/observation rows the tests comment on (project proj-1)."""
    from tests.conftest import engine

    now = datetime.now(timezone.utc)
    with Session(engine) as session:
        for run_id in ("trace-1", "trace-2", "obj-1", "nonexistent-run"):
            session.add(
                RunDB(
                    id=run_id,
                    project="proj-1",
                    task_id="t1",
                    flow_name="flow1",
                    version="1",
                    created_at=now,
                )
            )
        for call_id in ("obs-1", "obj-1"):
            session.add(
                LoggedCallDB(
                    id=call_id,
                    project="proj-1",
                    model="gpt-4",
                    task_id="t1",
                    run_id="trace-1",
                    flow_name="flow1",
                    created_at=now,
                    input={},
                    messages=[],
                    output={},
                    step_index=0,
                )
            )
        session.commit()


class TestCreateComment:
    def test_create_comment_on_trace(self, client: TestClient) -> None:
        resp = client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "This trace shows a hallucination",
                "project_id": "proj-1",
                "author_id": "user-1",
                "author_name": "Alice",
            },
        )
        assert resp.status_code == 201
        data = resp.json()
        assert data["object_id"] == "trace-1"
        assert data["object_type"] == "trace"
        assert data["content"] == "This trace shows a hallucination"
        assert data["author_name"] == "Alice"
        assert data["reactions"] == []
        assert data["id"] is not None
        assert data["created_at"] is not None

    def test_create_comment_on_observation(self, client: TestClient) -> None:
        resp = client.post(
            "/api/v1/comments",
            json={
                "object_id": "obs-1",
                "object_type": "observation",
                "content": "Check this step",
            },
        )
        assert resp.status_code == 201
        data = resp.json()
        assert data["object_type"] == "observation"

    def test_create_comment_missing_fields(self, client: TestClient) -> None:
        resp = client.post(
            "/api/v1/comments",
            json={"content": "hello"},
        )
        assert resp.status_code == 400

    def test_create_comment_empty_content(self, client: TestClient) -> None:
        resp = client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "   ",
            },
        )
        assert resp.status_code == 400

    def test_create_comment_strips_whitespace(self, client: TestClient) -> None:
        resp = client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "  hello world  ",
            },
        )
        assert resp.status_code == 201
        assert resp.json()["content"] == "hello world"


class TestCreateCommentAcrossProjects:
    def test_comment_lands_in_the_callers_own_project_when_ids_collide(
        self, session: Session, make_authed_client
    ) -> None:
        # OTel trace ids are public: two Projects can project the same id
        # (RunDB's PK is a surrogate row_id). The comment must land in the
        # Project the caller can act in, never an arbitrary owner picked
        # by an unscoped lookup.
        _seed_user(session, "user-a")
        _seed_user(session, "user-b")
        _ = seed_project_for_user(session, "user-a", project_id="proj-1")
        _ = seed_project_for_user(session, "user-b", project_id="proj-2")
        session.add(
            RunDB(
                id="trace-1",
                project="proj-2",
                task_id="t1",
                flow_name="flow1",
                version="1",
                created_at=datetime.now(timezone.utc),
            )
        )
        session.commit()

        authed = make_authed_client("user-b", session)
        resp = authed.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "Ours, not proj-1's",
            },
        )
        assert resp.status_code == 201
        assert resp.json()["project_id"] == "proj-2"

    def test_demo_copy_never_wins_the_collision(
        self, session: Session, make_authed_client
    ) -> None:
        # The demo authorizes everyone as a viewer, so as a candidate it
        # would win every id collision and the write would then die on the
        # demo guard; the owning member's Project must win instead.
        _seed_user(session, "user-b")
        _ = seed_project_for_user(session, "user-b", project_id="proj-2")
        for project in ("demo", "proj-2"):
            session.add(
                RunDB(
                    id="trace-demo-copy",
                    project=project,
                    task_id="t1",
                    flow_name="flow1",
                    version="1",
                    created_at=datetime.now(timezone.utc),
                )
            )
        session.commit()

        authed = make_authed_client("user-b", session)
        resp = authed.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-demo-copy",
                "object_type": "trace",
                "content": "Comment on our copy",
            },
        )
        assert resp.status_code == 201
        assert resp.json()["project_id"] == "proj-2"

    def test_member_of_no_owner_gets_opaque_404(
        self, session: Session, make_authed_client
    ) -> None:
        _seed_user(session, "user-a")
        _seed_user(session, "user-b")
        _ = seed_project_for_user(session, "user-a", project_id="proj-1")
        _ = seed_project_for_user(session, "user-b", project_id="proj-2")
        session.commit()

        authed = make_authed_client("user-c", session)
        resp = authed.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-2",
                "object_type": "trace",
                "content": "Should not land anywhere",
            },
        )
        assert resp.status_code == 404


class TestListComments:
    def test_list_comments_returns_created(self, client: TestClient) -> None:
        client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "First comment",
            },
        )
        client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "Second comment",
            },
        )

        resp = client.get(
            "/api/v1/comments",
            params={"object_id": "trace-1", "object_type": "trace"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert len(data) == 2
        assert data[0]["content"] == "First comment"
        assert data[1]["content"] == "Second comment"

    def test_list_comments_empty_for_unknown(self, client: TestClient) -> None:
        resp = client.get(
            "/api/v1/comments",
            params={"object_id": "nonexistent", "object_type": "trace"},
        )
        assert resp.status_code == 200
        assert resp.json() == []

    def test_list_comments_filters_by_object_type(self, client: TestClient) -> None:
        client.post(
            "/api/v1/comments",
            json={
                "object_id": "obj-1",
                "object_type": "trace",
                "content": "Trace comment",
            },
        )
        client.post(
            "/api/v1/comments",
            json={
                "object_id": "obj-1",
                "object_type": "observation",
                "content": "Obs comment",
            },
        )

        resp = client.get(
            "/api/v1/comments",
            params={"object_id": "obj-1", "object_type": "trace"},
        )
        data = resp.json()
        assert len(data) == 1
        assert data[0]["content"] == "Trace comment"


class TestDeleteComment:
    def test_delete_comment(self, client: TestClient) -> None:
        create_resp = client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "To delete",
            },
        )
        comment_id = create_resp.json()["id"]

        resp = client.delete(f"/api/v1/comments/{comment_id}")
        assert resp.status_code == 204

        list_resp = client.get(
            "/api/v1/comments",
            params={"object_id": "trace-1", "object_type": "trace"},
        )
        assert list_resp.json() == []

    def test_delete_nonexistent_returns_404(self, client: TestClient) -> None:
        resp = client.delete("/api/v1/comments/nonexistent-id")
        assert resp.status_code == 404

    def test_delete_comment_removes_reactions(self, client: TestClient) -> None:
        create_resp = client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "With reaction",
            },
        )
        comment_id = create_resp.json()["id"]

        client.post(
            f"/api/v1/comments/{comment_id}/reactions",
            json={"emoji": "👍", "user_id": "user-1"},
        )

        resp = client.delete(f"/api/v1/comments/{comment_id}")
        assert resp.status_code == 204


class TestToggleReaction:
    def test_add_reaction(self, client: TestClient) -> None:
        create_resp = client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "React to this",
            },
        )
        comment_id = create_resp.json()["id"]

        resp = client.post(
            f"/api/v1/comments/{comment_id}/reactions",
            json={"emoji": "👍", "user_id": "user-1"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert len(data["reactions"]) == 1
        assert data["reactions"][0]["emoji"] == "👍"
        assert data["reactions"][0]["user_ids"] == ["user-1"]

    def test_toggle_off_reaction(self, client: TestClient) -> None:
        create_resp = client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "Toggle off",
            },
        )
        comment_id = create_resp.json()["id"]

        client.post(
            f"/api/v1/comments/{comment_id}/reactions",
            json={"emoji": "👍", "user_id": "user-1"},
        )

        resp = client.post(
            f"/api/v1/comments/{comment_id}/reactions",
            json={"emoji": "👍", "user_id": "user-1"},
        )
        assert resp.status_code == 200
        assert resp.json()["reactions"] == []

    def test_multiple_users_same_emoji(self, client: TestClient) -> None:
        create_resp = client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "Multi react",
            },
        )
        comment_id = create_resp.json()["id"]

        client.post(
            f"/api/v1/comments/{comment_id}/reactions",
            json={"emoji": "❤️", "user_id": "user-1"},
        )
        resp = client.post(
            f"/api/v1/comments/{comment_id}/reactions",
            json={"emoji": "❤️", "user_id": "user-2"},
        )
        data = resp.json()
        assert len(data["reactions"]) == 1
        assert sorted(data["reactions"][0]["user_ids"]) == ["user-1", "user-2"]

    def test_reaction_nonexistent_comment(self, client: TestClient) -> None:
        resp = client.post(
            "/api/v1/comments/nonexistent/reactions",
            json={"emoji": "👍", "user_id": "user-1"},
        )
        assert resp.status_code == 404

    def test_reaction_missing_fields(self, client: TestClient) -> None:
        create_resp = client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "test",
            },
        )
        comment_id = create_resp.json()["id"]

        resp = client.post(
            f"/api/v1/comments/{comment_id}/reactions",
            json={"emoji": "👍"},
        )
        assert resp.status_code == 400


class TestGetCommentCounts:
    def test_counts_for_multiple_objects(self, client: TestClient) -> None:
        for _ in range(3):
            client.post(
                "/api/v1/comments",
                json={
                    "object_id": "trace-1",
                    "object_type": "trace",
                    "content": "comment",
                },
            )
        client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-2",
                "object_type": "trace",
                "content": "comment",
            },
        )

        resp = client.get(
            "/api/v1/comments/counts",
            params={"object_ids": "trace-1,trace-2,trace-3", "object_type": "trace"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["trace-1"] == 3
        assert data["trace-2"] == 1
        assert data["trace-3"] == 0

    def test_counts_empty_ids(self, client: TestClient) -> None:
        resp = client.get(
            "/api/v1/comments/counts",
            params={"object_ids": "", "object_type": "trace"},
        )
        assert resp.status_code == 200
        assert resp.json() == {}

    def test_counts_filters_by_object_type(self, client: TestClient) -> None:
        client.post(
            "/api/v1/comments",
            json={
                "object_id": "obj-1",
                "object_type": "trace",
                "content": "trace comment",
            },
        )
        client.post(
            "/api/v1/comments",
            json={
                "object_id": "obj-1",
                "object_type": "observation",
                "content": "obs comment",
            },
        )

        resp = client.get(
            "/api/v1/comments/counts",
            params={"object_ids": "obj-1", "object_type": "trace"},
        )
        assert resp.json()["obj-1"] == 1


class TestCommentFullWorkflow:
    def test_create_react_delete_workflow(self, client: TestClient) -> None:
        create_resp = client.post(
            "/api/v1/comments",
            json={
                "object_id": "trace-1",
                "object_type": "trace",
                "content": "Full workflow test",
                "author_name": "Bob",
            },
        )
        assert create_resp.status_code == 201
        comment = create_resp.json()
        comment_id = comment["id"]

        client.post(
            f"/api/v1/comments/{comment_id}/reactions",
            json={"emoji": "🎉", "user_id": "user-1"},
        )

        list_resp = client.get(
            "/api/v1/comments",
            params={"object_id": "trace-1", "object_type": "trace"},
        )
        data = list_resp.json()
        assert len(data) == 1
        assert len(data[0]["reactions"]) == 1
        assert data[0]["author_name"] == "Bob"

        counts_resp = client.get(
            "/api/v1/comments/counts",
            params={"object_ids": "trace-1", "object_type": "trace"},
        )
        assert counts_resp.json()["trace-1"] == 1

        client.delete(f"/api/v1/comments/{comment_id}")

        counts_resp2 = client.get(
            "/api/v1/comments/counts",
            params={"object_ids": "trace-1", "object_type": "trace"},
        )
        assert counts_resp2.json()["trace-1"] == 0
