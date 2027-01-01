# pyright: reportAny=false, reportDeprecated=false, reportUnknownArgumentType=false, reportUnknownVariableType=false, reportUnusedCallResult=false, reportUnusedImport=false, reportUnknownParameterType=false, reportMissingParameterType=false, reportUnknownMemberType=false

"""Tests for the Score domain API.

Scores are domain records, not synthetic spans. This tests the native
``POST /api/v1/traces/{trace_id}/scores`` and
``POST /api/v1/observations/{span_id}/scores`` endpoints that create scores
directly via an API call, not by encoding them as fake spans.
"""

import pytest
from datetime import datetime, timezone
from fastapi.testclient import TestClient
from sqlmodel import Session, select, text

from apo.db import engine, init_db
from apo.models.db import RunDB, LoggedCallDB, RunMetricDB, CallMetricDB, UserDB

from .conftest import seed_project_for_user

_NOW = datetime.now(timezone.utc)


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


@pytest.fixture
def app_client():
    init_db()
    from apo.api import app
    from apo.db import get_session
    from unittest.mock import patch

    def get_session_override():
        with Session(engine) as s:
            yield s

    app.dependency_overrides[get_session] = get_session_override

    # AUTH_SECRET="" is open-dev mode: requests carry no identity and
    # authorize through the legacy owner fallback.
    with patch.dict("os.environ", {"AUTH_SECRET": ""}):
        client = TestClient(app)
        yield client

    app.dependency_overrides.clear()


@pytest.fixture(autouse=True)
def clean_db():
    init_db()
    yield
    with Session(engine) as session:
        session.execute(text("DELETE FROM call_metrics"))
        session.execute(text("DELETE FROM run_metrics"))
        session.execute(text("DELETE FROM logged_calls"))
        session.execute(text("DELETE FROM runs"))
        session.commit()


class TestTraceScoreAPI:
    def test_create_trace_score(self, app_client: TestClient):
        with Session(engine) as s:
            s.add(RunDB(id="score-test-trace", project="default", environment="default", created_at=_NOW))
            s.commit()

        response = app_client.post(
            "/api/v1/traces/score-test-trace/scores",
            json={
                "name": "helpfulness",
                "value": 0.85,
                "data_type": "NUMERIC",
                "source": "EVAL",
                "comment": "agent was helpful",
            },
        )

        assert response.status_code == 200
        data = response.json()
        assert data["name"] == "helpfulness"

        with Session(engine) as s:
            metrics = list(
                s.exec(  # pyright: ignore[reportCallIssue]
                    text("SELECT * FROM run_metrics WHERE run_id = 'score-test-trace' AND metric_name = 'helpfulness'")  # pyright: ignore[reportArgumentType]
                )
            )
            assert len(metrics) == 1

    def test_create_categorical_score(self, app_client: TestClient):
        with Session(engine) as s:
            s.add(RunDB(id="cat-test-trace", project="default", environment="default", created_at=_NOW))
            s.commit()

        response = app_client.post(
            "/api/v1/traces/cat-test-trace/scores",
            json={
                "name": "verdict",
                "value": "pass",
                "data_type": "CATEGORICAL",
                "source": "EVAL",
            },
        )

        assert response.status_code == 200

    def test_create_boolean_score(self, app_client: TestClient):
        with Session(engine) as s:
            s.add(RunDB(id="bool-test-trace", project="default", environment="default", created_at=_NOW))
            s.commit()

        response = app_client.post(
            "/api/v1/traces/bool-test-trace/scores",
            json={
                "name": "passed",
                "value": True,
                "data_type": "BOOLEAN",
                "source": "EVAL",
            },
        )

        assert response.status_code == 200


class TestSessionScoreProject:
    """Session score writes resolve the Project from the target's owners."""

    def test_session_score_cannot_land_in_the_demo_project(
        self, session: Session, make_authed_client
    ) -> None:
        # The demo authorizes everyone as a viewer without honoring the
        # member floor, so as a candidate it would win and the score row
        # would land in the read-only demo project.
        _seed_user(session, "user-b")
        _ = seed_project_for_user(session, "user-b", project_id="proj-2")
        session.add(
            RunDB(
                id="demo-only-trace",
                project="demo",
                environment="default",
                created_at=_NOW,
            )
        )
        session.commit()

        authed = make_authed_client("user-b", session)
        resp = authed.post(
            "/api/v1/traces/demo-only-trace/scores",
            json={"name": "helpfulness", "value": 1.0, "source": "EVAL"},
        )
        assert resp.status_code == 404
        assert (
            session.exec(
                select(RunMetricDB).where(
                    RunMetricDB.run_id == "demo-only-trace",
                    RunMetricDB.project == "demo",
                )
            ).first()
            is None
        )

    def test_member_score_lands_in_the_callers_own_project_when_demo_shares_the_id(
        self, session: Session, make_authed_client
    ) -> None:
        _seed_user(session, "user-b")
        _ = seed_project_for_user(session, "user-b", project_id="proj-2")
        for project in ("demo", "proj-2"):
            session.add(
                RunDB(
                    id="shared-score-trace",
                    project=project,
                    environment="default",
                    created_at=_NOW,
                )
            )
        session.commit()

        authed = make_authed_client("user-b", session)
        resp = authed.post(
            "/api/v1/traces/shared-score-trace/scores",
            json={"name": "helpfulness", "value": 1.0, "source": "EVAL"},
        )
        assert resp.status_code == 200
        metric = session.exec(
            select(RunMetricDB).where(RunMetricDB.run_id == "shared-score-trace")
        ).first()
        assert metric is not None
        assert metric.project == "proj-2"

    def test_bulk_observation_score_reports_call_not_found(
        self, session: Session, make_authed_client
    ) -> None:
        _seed_user(session, "user-b")
        _ = seed_project_for_user(session, "user-b", project_id="proj-2")
        session.commit()

        authed = make_authed_client("user-b", session)
        resp = authed.post(
            "/api/v1/scores/bulk",
            json={
                "observation_id": "missing-call",
                "scores": [{"name": "q", "value": 1.0}],
            },
        )
        assert resp.status_code == 404
        assert resp.json()["detail"] == "Call not found"


class TestObservationScoreAPI:
    def test_create_observation_score(self, app_client: TestClient):
        with Session(engine) as s:
            s.add(RunDB(id="obs-test-trace", project="default", environment="default", created_at=_NOW))
            s.add(LoggedCallDB(  # pyright: ignore[reportCallIssue]
                id="obs-test-call",
                run_id="obs-test-trace",
                project="default",
                task_id="",
                model="gpt-4o",
                created_at=_NOW,
                observation_type="GENERATION",
                messages=[],
            ))
            s.commit()

        response = app_client.post(
            "/api/v1/observations/obs-test-call/scores",
            json={
                "name": "accuracy",
                "value": 1.0,
                "data_type": "NUMERIC",
                "source": "EVAL",
            },
        )

        assert response.status_code == 200
