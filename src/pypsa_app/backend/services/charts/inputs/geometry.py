"""The `geometry` source: vector features drawn as polygons, points or lines."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING, Any, Final

import geopandas as gpd
import numpy as np
import pandas as pd
import shapely

from pypsa_app.backend.errors import UnprocessableError
from pypsa_app.backend.schemas.chart_inputs import GeometryData
from pypsa_app.backend.schemas.charts import ChartLint, ChartPayload, GeometryChart
from pypsa_app.backend.services.charts.inputs.readers import (
    apply_filters,
    local_path,
    read_frame,
    read_vector,
)
from pypsa_app.backend.services.charts.inputs.window import resolve_window
from pypsa_app.backend.services.charts.lint import geometry_lint
from pypsa_app.backend.services.charts.titles import default_title

if TYPE_CHECKING:
    from collections.abc import Sequence
    from pathlib import Path

    from pypsa_app.backend.schemas.chart_inputs import Bbox, GeometryQuery, Join
    from pypsa_app.backend.services.charts.bind import Bound

MAX_VERTICES = 100_000
_PIXELS = 1000
_DECIMALS = 5
_MAX_DOUBLINGS = 8

_KINDS: Final = {
    "Polygon": "polygon",
    "MultiPolygon": "polygon",
    "Point": "point",
    "MultiPoint": "point",
    "LineString": "line",
    "MultiLineString": "line",
}
_FORM_OF = {"polygon": "choropleth", "point": "points", "line": "lines"}
_KIND_OF = {form: kind for kind, form in _FORM_OF.items()}


def _check_columns(frame: pd.DataFrame, *names: str | None) -> None:
    for name in names:
        if name is not None and name not in frame.columns:
            names_ = [c for c in map(str, frame.columns) if c != "geometry"]
            msg = f"unknown property {name!r}. Properties: {', '.join(names_)}"
            raise UnprocessableError(msg)


def _check_kinds(features: gpd.GeoDataFrame, form: str, filename: str) -> None:
    wanted = _KIND_OF[form]
    for geom_type in features.geometry.geom_type.unique():
        kind = _KINDS.get(str(geom_type))
        if kind == wanted:
            continue
        hint = f"the {_FORM_OF[kind]} form draws them" if kind else "no form draws them"
        msg = (
            f"{filename} holds {geom_type} features, which the {form} form "
            f"cannot draw; {hint}"
        )
        raise UnprocessableError(msg)


def _numeric(values: pd.Series, column: str) -> pd.Series:
    if not pd.api.types.is_numeric_dtype(values) or pd.api.types.is_bool_dtype(values):
        msg = f"column {column!r} is not numeric"
        raise UnprocessableError(msg)
    return values


def _key_strings(values: pd.Series) -> pd.Series:
    """Keys as strings, an integral float written as its integer (`3.0` as `3`)."""
    if pd.api.types.is_float_dtype(values):
        return values.map(
            lambda v: str(int(v)) if np.isfinite(v) and v == int(v) else str(v)
        )
    return values.astype(str)


def _joined(
    features: gpd.GeoDataFrame, join: Join, path: Path
) -> tuple[gpd.GeoDataFrame, str, int]:
    """`features` with the aggregated join value, and the unmatched count."""
    table = apply_filters(read_frame(path), join.filters)
    key = join.key or join.on
    _check_columns(table, key, join.value)
    _check_columns(features, join.on)
    table = table.assign(
        _key=_key_strings(table[key]),
        _value=_numeric(table[join.value], join.value),
    )
    grouped = table.groupby("_key")["_value"].agg(join.aggregate)
    matched = _key_strings(features[join.on]).map(grouped)
    unmatched = int(matched.isna().sum())
    features = features.drop(columns=[join.value], errors="ignore")
    features[join.value] = matched.to_numpy()
    return features, join.value, unmatched


def _parts(geom: shapely.Geometry, kind: str) -> shapely.Geometry:
    """`geom` with only the parts of the dimension `kind` draws."""
    if geom.is_empty:
        return geom
    keep = [p for p in shapely.get_parts(geom) if _KINDS.get(p.geom_type) == kind]
    if not keep:
        return shapely.Point()
    if len(keep) == 1:
        return keep[0]
    return shapely.union_all(keep) if kind != "point" else shapely.multipoints(keep)


def _clip(
    features: gpd.GeoDataFrame, kind: str, bbox: Bbox, mask: shapely.Geometry | None
) -> gpd.GeoDataFrame:
    geoms = features.geometry.to_numpy()
    if kind == "point":
        area = mask if mask is not None else shapely.box(*bbox)
        keep = shapely.intersects(geoms, area)
        return features[keep]
    if mask is None:
        clipped = shapely.clip_by_rect(geoms, *bbox)
    else:
        clipped = shapely.intersection(shapely.make_valid(geoms), mask)
    clipped = np.array([_parts(g, kind) for g in clipped], dtype=object)
    return features.set_geometry(
        gpd.GeoSeries(clipped, index=features.index, crs=features.crs)
    )[~shapely.is_empty(clipped)]


def _round(geoms: np.ndarray) -> np.ndarray:
    out: np.ndarray = shapely.transform(geoms, lambda c: np.round(c, _DECIMALS))
    return out


def _vertices(features: gpd.GeoDataFrame) -> int:
    return int(shapely.get_num_coordinates(features.geometry.to_numpy()).sum())


def _simplify(
    features: gpd.GeoDataFrame, pixel: float
) -> tuple[gpd.GeoDataFrame, float | None]:
    if _vertices(features) <= MAX_VERTICES:
        return features, None
    tolerance = pixel / 4
    simple = features
    for step in range(_MAX_DOUBLINGS + 1):
        simple = features.set_geometry(
            features.geometry.simplify(tolerance, preserve_topology=True)
        )
        if _vertices(simple) <= MAX_VERTICES or step == _MAX_DOUBLINGS:
            break
        tolerance *= 2
    return simple, tolerance


def _cap_points(
    features: gpd.GeoDataFrame, kind: str, value: str | None, notes: list[str]
) -> gpd.GeoDataFrame:
    """At most `MAX_VERTICES` points, the largest by `value`."""
    if kind != "point" or len(features) <= MAX_VERTICES:
        return features
    if value is not None:
        features = features.sort_values(value, ascending=False, na_position="last")
    if value is None:
        notes.append(f"kept the first {MAX_VERTICES} points")
    else:
        notes.append(f"kept the {MAX_VERTICES} points with the largest {value}")
    return features.iloc[:MAX_VERTICES]


def _amount(value: float, unit: str | None) -> str:
    text = f"{value:,.0f}" if abs(value) >= 10 else f"{value:,.3g}"  # noqa: PLR2004
    return f"{text} {unit}" if unit else text


def _binned(
    features: gpd.GeoDataFrame, query: GeometryQuery, value: str, notes: list[str]
) -> gpd.GeoDataFrame:
    """Points under `bin_below` summed per `bin` cell and category, at their
    value-weighted centre; the others kept as they are.
    """
    size = query.bin
    assert size is not None  # noqa: S101
    values = features[value].fillna(0.0).astype(float)
    small = (
        values < query.bin_below
        if query.bin_below is not None
        else pd.Series(data=True, index=features.index)
    )
    part = features[small]
    if part.empty:
        return features
    # Points have no area, so a centre in degrees is exact.
    centres = shapely.centroid(part.geometry.to_numpy())
    lon, lat = shapely.get_x(centres), shapely.get_y(centres)
    weight = values[small].abs().to_numpy()
    frame = pd.DataFrame(
        {
            "_i": np.floor(lon / size),
            "_j": np.floor(lat / size),
            "_cat": part[query.category] if query.category else "",
            "_v": values[small].to_numpy(),
            "_wx": lon * weight,
            "_wy": lat * weight,
            "_w": weight,
            "_x": lon,
            "_y": lat,
        }
    )
    groups = frame.groupby(["_i", "_j", "_cat"], sort=False)
    summed = groups.agg(
        _v=("_v", "sum"),
        _wx=("_wx", "sum"),
        _wy=("_wy", "sum"),
        _w=("_w", "sum"),
        _x=("_x", "mean"),
        _y=("_y", "mean"),
        _n=("_v", "size"),
    ).reset_index()
    weighted = summed["_w"] > 0
    divisor = summed["_w"].where(weighted, 1)
    xs = np.where(weighted, summed["_wx"] / divisor, summed["_x"])
    ys = np.where(weighted, summed["_wy"] / divisor, summed["_y"])
    cells = gpd.GeoDataFrame(
        {
            value: summed["_v"].to_numpy(),
            "name": [f"{n} units summed" for n in summed["_n"]],
            **({query.category: summed["_cat"].to_numpy()} if query.category else {}),
        },
        geometry=gpd.points_from_xy(xs, ys),
        crs=features.crs,
    )
    below = (
        ""
        if query.bin_below is None
        else f" under {_amount(query.bin_below, query.unit)}"
    )
    notes.append(
        f"{len(part):,} points{below} summed into {len(cells):,} cells of {size:g}°"
    )
    kept = features[~small]
    return gpd.GeoDataFrame(
        pd.concat([kept, cells], ignore_index=True), crs=features.crs
    )


def _floored(
    features: gpd.GeoDataFrame, query: GeometryQuery, value: str, notes: list[str]
) -> gpd.GeoDataFrame:
    floor = query.floor
    assert floor is not None  # noqa: S101
    values = features[value].fillna(0.0).astype(float)
    low = values < floor
    if low.any():
        notes.append(
            f"left out {int(low.sum()):,} points under {_amount(floor, query.unit)}, "
            f"{_amount(float(values[low].sum()), query.unit)} in all"
        )
    return features[~low]


def _in_view(features: gpd.GeoDataFrame, value: str | None, unit: str | None) -> str:
    count = f"{len(features):,} points in view"
    if value is None:
        return count
    total = float(features[value].fillna(0.0).astype(float).sum())
    return f"{count}, {_amount(total, unit)} in all"


def _point_pass(
    features: gpd.GeoDataFrame, query: GeometryQuery, value: str, notes: list[str]
) -> gpd.GeoDataFrame:
    """Points summed per cell and floored as the query says, largest first so
    the small ones are drawn on top, with their count and total as the first note.
    """
    if query.bin is not None:
        features = _binned(features, query, value, notes)
    if query.floor is not None:
        features = _floored(features, query, value, notes)
    if features.empty:
        msg = "no point is left above the floor"
        raise UnprocessableError(msg)
    notes.insert(0, _in_view(features, value, query.unit))
    return features.sort_values(value, ascending=False, na_position="last")


def _scalar(value: Any) -> Any:
    if value is None or (isinstance(value, float) and np.isnan(value)):
        return None
    if isinstance(value, np.generic):
        value = value.item()
    return None if value is pd.NA else value


def _feature_json(
    features: gpd.GeoDataFrame, columns: Sequence[str | None]
) -> list[dict[str, Any]]:
    """GeoJSON features carrying only the present `columns` as properties."""
    keep = list(dict.fromkeys(c for c in columns if c and c in features.columns))
    rows = (
        features[keep].to_dict("records")
        if keep
        else [{} for _ in range(len(features))]
    )
    out = [
        {
            "type": "Feature",
            "properties": {k: _scalar(v) for k, v in row.items()},
            "geometry": shapely.geometry.mapping(geom),
        }
        for row, geom in zip(rows, features.geometry, strict=True)
    ]
    result: list[dict[str, Any]] = json.loads(json.dumps(out))
    return result


class GeometrySource:
    """Vector features of an input file, drawn as polygons, points or lines."""

    name: Final = "geometry"
    binds: Final = "files"

    def render(self, definition: GeometryChart, bound: Bound) -> ChartPayload:
        """Read, join, clip, thin and simplify the bound features."""
        query = definition.query
        resolved = bound.locals
        path = local_path(resolved, definition.files[0])
        features = read_vector(path, lon=query.lon, lat=query.lat, wkt=query.wkt)
        features = features[~features.geometry.is_empty & features.geometry.notna()]
        features = apply_filters(features, query.filters)
        if features.empty:
            msg = f"no features of {path.name} remain after filtering"
            raise UnprocessableError(msg)
        form = definition.form
        _check_kinds(features, form, path.name)
        kind = _KIND_OF[form]
        notes: list[str] = []

        value = query.value
        if query.join is not None:
            features, value, unmatched = _joined(
                features, query.join, local_path(resolved, definition.files[1])
            )
            if unmatched:
                plural = "feature" if unmatched == 1 else "features"
                notes.append(f"{unmatched} {plural} without a joined value")
        _check_columns(features, value, query.category)
        if value is not None:
            _numeric(features[value], value)

        default: Bbox = tuple(float(v) for v in features.total_bounds)  # type: ignore[assignment]
        frame = resolve_window(query.window, resolved, default)
        if query.window is not None:
            features = _clip(features, kind, frame.bbox, frame.mask)
        west, south, east, north = frame.bbox
        pixel = max(east - west, north - south) / _PIXELS
        if kind != "point":
            bounds = shapely.bounds(features.geometry.to_numpy())
            diagonal = np.hypot(
                bounds[:, 2] - bounds[:, 0], bounds[:, 3] - bounds[:, 1]
            )
            features = features[diagonal >= pixel]
        if features.empty:
            msg = "the window holds no features"
            raise UnprocessableError(msg)

        if kind == "point" and value is not None:
            features = _point_pass(features, query, value, notes)
        features = _cap_points(features, kind, value, notes)
        features, tolerance = _simplify(features, pixel)
        if tolerance is not None:
            notes.append(f"simplified with tolerance {tolerance:g}°")
        features = features.set_geometry(_round(features.geometry.to_numpy()))

        out = _feature_json(features, [value, query.category, "name"])
        key = hashlib.sha256(json.dumps(out, sort_keys=True).encode()).hexdigest()[:16]
        title = query.title or value or path.stem
        return ChartPayload(
            data=GeometryData(
                geometry=kind,
                features=out,
                value=value,
                category=query.category,
                name=title,
                key=key,
                simplified=tolerance,
                bbox=frame.bbox,
                context=frame.context,
            ),
            unit=query.unit,
            title=title,
            notes=[*notes, *query.notes],
        )

    def title(self, definition: GeometryChart) -> str:
        """The generic subject and form title."""
        return default_title(definition)

    def lint(self, definition: GeometryChart, payload: ChartPayload) -> ChartLint:  # noqa: ARG002
        """What the payload draws, counted as its kind."""
        return geometry_lint(payload)

    def check(self, definition: GeometryChart) -> None:
        """No rule beyond the variant's own."""


SOURCE = GeometrySource()
