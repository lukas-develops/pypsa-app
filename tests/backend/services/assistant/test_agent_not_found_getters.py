"""Not-found paths of the getters the agent routes delegate to."""

from pypsa_app.backend.errors import NotFoundError


def test_not_found_error_is_a_404_with_the_wire_shape() -> None:
    err = NotFoundError("Thing not found")
    assert err.status_code == 404
    assert err.body() == {"detail": "Thing not found"}
