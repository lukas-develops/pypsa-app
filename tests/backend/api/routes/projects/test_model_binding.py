"""Project routes: creating a project bound to a registry model, cloning it."""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from knowledge import Registry
from pypsa_app.backend.models import Project
from tests.support.knowledge import FIXTURE_TREE
from tests.support.settings import settings_override
from tests.support.users import add_project, add_user, authenticate_as

ALPHA = Registry.open(FIXTURE_TREE).manifest("alpha").workflow


@pytest.fixture(autouse=True)
def _fixture_registry() -> None:
    settings_override(
        app={"knowledge_dir": str(FIXTURE_TREE), "default_model": "alpha"}
    )


def _create(app: FastAPI, db: Session, body: dict[str, object]) -> dict[str, object]:
    authenticate_as(app, add_user(db))
    res = TestClient(app).post("/projects/", json=body)
    assert res.status_code == 201, res.text
    return res.json()


def test_create_binds_the_named_or_the_default_model(app: FastAPI, db: Session) -> None:
    for body, model_id in (
        ({"model": "alpha"}, "alpha"),
        ({}, "alpha"),
        ({"model": None}, None),
    ):
        assert _create(app, db, body)["model_id"] == model_id, body


def _project(app: FastAPI, db: Session, **fields: object) -> Project:
    owner = add_user(db)
    project = add_project(db, owner)
    for key, value in fields.items():
        setattr(project, key, value)
    db.commit()
    authenticate_as(app, owner)
    return project


def _clone(app: FastAPI, project: Project, body: dict[str, object]):
    return TestClient(app).post(f"/projects/{project.id}/workflow", json=body)


def test_a_clone_binds_what_it_names(app: FastAPI, db: Session) -> None:
    """A model by id, a url without a model, or the bound or default one."""
    url = "https://example.com/w.git"
    pinned = ("alpha", ALPHA.repository, ALPHA.pinned_ref)
    for bound, body, expected in (
        (None, {"workflow": "alpha"}, pinned),
        (
            None,
            {"workflow": "alpha", "ref": "deadbeef"},
            ("alpha", ALPHA.repository, "deadbeef"),
        ),
        ("alpha", {"workflow": url, "ref": "main"}, (None, url, "main")),
        ("alpha", {}, pinned),
        (None, {}, pinned),
    ):
        project = _project(app, db, model_id=bound)

        res = _clone(app, project, body)

        assert res.status_code == 202, res.text
        db.refresh(project)
        assert (
            project.model_id,
            project.workflow_url,
            project.workflow_ref,
        ) == expected, (bound, body)


def test_an_unknown_model_is_a_422_listing_the_registry(
    app: FastAPI, db: Session
) -> None:
    project = _project(app, db)

    for res in (
        TestClient(app).post("/projects/", json={"model": "nonsense"}),
        _clone(app, project, {"workflow": "nonsense"}),
    ):
        assert res.status_code == 422, res.text
        assert "alpha" in res.json()["detail"]


def test_a_conflicting_clone_after_binding_is_a_409_naming_the_model(
    app: FastAPI, db: Session
) -> None:
    project = _project(
        app, db, model_id="alpha", workflow_url=ALPHA.repository, workflow_error="x"
    )

    res = _clone(app, project, {"workflow": "https://example.com/other.git"})

    assert res.status_code == 409, res.text
    assert "alpha" in res.json()["detail"]
