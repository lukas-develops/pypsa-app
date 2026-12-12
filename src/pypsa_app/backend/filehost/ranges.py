"""Single-range ``Range`` header handling."""

from __future__ import annotations

import re
from typing import Literal

_RANGE = re.compile(r"^bytes=(\d*)-(\d*)$")


def parse_range(  # noqa: PLR0911
    header: str | None, size: int
) -> tuple[int, int] | Literal["unsatisfiable"] | None:
    """The inclusive byte range to serve, None for the full body.

    Multi-range and malformed headers are ignored, as the spec allows.
    """
    if not header:
        return None
    match = _RANGE.match(header.strip())
    if match is None:
        return None
    first, last = match.groups()
    if not first and not last:
        return None
    if not first:
        suffix = int(last)
        if suffix == 0 or size == 0:
            return "unsatisfiable"
        return max(size - suffix, 0), size - 1
    start = int(first)
    end = min(int(last), size - 1) if last else size - 1
    if start >= size or (last and int(last) < start):
        return "unsatisfiable"
    return start, end
