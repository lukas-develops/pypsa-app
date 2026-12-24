"""A whitespace-only report or map name is refused, as a project name is."""

import pytest
from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from pypsa_app.backend.api.routes.maps import router as maps_router
from pypsa_app.backend.api.routes.reports import router as reports_router
from tests.support.users import add_project, admin_user


@pytest.fixture
def routers() -> tuple[tuple[APIRouter, str], ...]:
    return ((maps_router, "/maps"), (reports_router, "/reports"))


@pytest.fixture
def client(app: FastAPI) -> TestClient:
    return TestClient(app)


def test_a_blank_name_is_refused_on_create_and_rename(
    client: TestClient, db: Session
) -> None:
    project = str(add_project(db, admin_user(db)).id)
    for path in ("/reports/", "/maps/"):
        made = client.post(path, json={"name": "Real", "project_id": project})
        assert made.status_code == 201, made.text
        made = made.json()

        for res in (
            client.post(path, json={"name": "   ", "project_id": project}),
            client.put(
                f"{path}{made['id']}",
                json={"updated_at": made["updated_at"], "name": " "},
            ),
        ):
            assert res.status_code == 422, res.text
            assert "name must not be blank" in res.text
