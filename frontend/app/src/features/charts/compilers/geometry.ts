/** Vector input files: polygons as a choropleth or outline, points as scatter, lines as polylines, over a map frame. */
import type { LinesSeriesOption, MapSeriesOption, ScatterSeriesOption, SeriesOption } from "echarts"
import { legendReferences, radiusFor } from "@/components/map"
import type { ChartTheme } from "@/lib/registry/chart-tokens"
import { formatQuantity } from "../format"
import {
  PIE_MAX_RADIUS_PX,
  POINT_MIN_RADIUS_PX,
  frameHeight,
  lineWidths,
  nameOf,
  numberProp,
  rampStops,
  visibleUnit,
  type Feature,
} from "../geo-style"
import { houseLegend } from "./legend"
import {
  boundingCoords,
  featureCollection,
  frameMap,
  geoComponent,
  layoutBox,
  valueScale,
} from "./maps"
import { applyTheme, CHART_FONT, FONT, INK } from "./theme"
import { escapeHtml, formatValue, itemTooltip, numberAt } from "./tooltip"
import type { Compiled, Compiler, GeometryData } from "./types"

const POINT_PX = 8
const KEY_GAP_PX = 10
const KEY_LABEL_PX = 14
const KEY_PAD_PX = 5
/** Above this many points an ink rim on each turns the map dark; they get a hairline in the card's ground instead. */
const DENSE_POINTS = 300
const DENSE_RIM_PX = 0.5
const TOTAL = "total"

const featuresOf = (data: GeometryData): Feature[] => data.features as Feature[]

/** The features with a name every one of them can be matched by. */
function named(features: Feature[]): Feature[] {
  return features.map((feature, i) => ({
    ...feature,
    properties: { ...feature.properties, name: nameOf(feature, i) },
  }))
}

type Pt = [number, number]

const isPt = (c: unknown): c is Pt =>
  Array.isArray(c) && typeof c[0] === "number" && typeof c[1] === "number"

/** One point per Point, one per part of a MultiPoint. */
function pointsOf(feature: Feature): Pt[] {
  const c = feature.geometry?.coordinates
  if (feature.geometry?.type === "MultiPoint") {
    return Array.isArray(c) ? c.filter(isPt).map(([x, y]): Pt => [x, y]) : []
  }
  return isPt(c) ? [[c[0], c[1]]] : []
}

/** One polyline per LineString, one per part of a MultiLineString. */
function linesOf(feature: Feature): Pt[][] {
  const c = feature.geometry?.coordinates
  if (!Array.isArray(c)) return []
  return (feature.geometry?.type === "MultiLineString" ? c : [c]) as Pt[][]
}

const unitOf = (payload: { unit?: string | null }) => visibleUnit(payload.unit)

/** The size key: reference circles side by side, each with its amount under it, in the bottom-right corner. */
function sizeKey(
  circles: { value: number; diameter: number }[],
  unit: string | undefined,
  theme: ChartTheme,
): { graphic: Record<string, unknown>; width: number; height: number } {
  const tallest = Math.max(...circles.map((c) => c.diameter))
  const slots = circles.map((c) => Math.max(c.diameter, 48))
  let x = 0
  const children = circles.flatMap((circle, i) => {
    const centre = x + slots[i]! / 2
    x += slots[i]! + KEY_GAP_PX
    return [
      {
        type: "circle",
        shape: { cx: centre, cy: tallest - circle.diameter / 2, r: circle.diameter / 2 },
        style: { fill: "transparent", stroke: theme.ink, lineWidth: INK.mark },
      },
      {
        type: "text",
        x: centre,
        y: tallest + 3,
        style: {
          text: formatQuantity(circle.value, unit),
          align: "center",
          verticalAlign: "top",
          fill: theme.ink,
          fontFamily: CHART_FONT,
          fontSize: FONT.amount,
        },
      },
    ]
  })
  const width = x - KEY_GAP_PX
  return {
    graphic: { type: "group", right: KEY_PAD_PX, bottom: KEY_PAD_PX, silent: true, children },
    width: width + 2 * KEY_PAD_PX,
    height: tallest + KEY_LABEL_PX + 2 * KEY_PAD_PX,
  }
}

export const compileGeometry: Compiler<"geometry"> = (payload, options) => {
  const { data, definition } = payload
  const { palette } = options
  const unit = unitOf(payload)
  const query = definition.source === "geometry" ? definition.query : null
  const features = named(featuresOf(data))
  const {
    map: frame,
    maps: frameMaps,
    basemap,
  } = frameMap({ bbox: data.bbox, context: data.context, key: data.key })
  const maps: NonNullable<Compiled["maps"]> = [
    ...(frameMaps ?? []),
    { key: data.key, geojson: featureCollection(features) },
  ]
  const tooltipName = (name: string) => escapeHtml(name)
  let series: SeriesOption[]
  let extra: Record<string, unknown> = {}
  let reserve = 0
  let pad = 0

  if (data.geometry === "polygon") {
    const outline = {
      areaColor: "transparent",
      borderColor: palette.theme.ink,
      borderWidth: INK.mark,
    }
    const rows = features.flatMap((feature, i) => {
      const value = numberProp(feature, data.value)
      return value === null ? [] : [{ name: nameOf(feature, i), value }]
    })
    const scale = data.value
      ? valueScale({
          values: rows.map((row) => row.value),
          unit,
          bands: query?.bands,
          range: query?.range,
          ramp: rampStops(query?.ramp, palette.theme),
          theme: palette.theme,
        })
      : null
    reserve = scale?.reserve ?? 0
    const layer: MapSeriesOption = {
      type: "map",
      map: data.key,
      roam: false,
      boundingCoords: boundingCoords(data.bbox),
      ...layoutBox(reserve),
      data: rows,
      label: { show: false },
      emphasis: { disabled: true },
      select: { disabled: true },
      itemStyle: scale
        ? { areaColor: "transparent", borderColor: palette.theme.landBorder, borderWidth: 0.5 }
        : outline,
    }
    series = [layer]
    if (scale) extra = { visualMap: scale.visualMap }
    extra.tooltip = itemTooltip(
      (p) => `${tooltipName(p.name)} ${formatValue(numberAt(p, 0), unit)}`,
      palette.theme,
    )
  } else if (data.geometry === "point") {
    const located = features.flatMap((feature) => {
      return pointsOf(feature).map((at) => ({ feature, at }))
    })
    const values = located.map(({ feature }) => numberProp(feature, data.value) ?? 0)
    const largest = values.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    const byCategory = new Map<string, number[]>()
    located.forEach(({ feature }, i) => {
      const key = data.category ? String(feature.properties?.[data.category] ?? "") : TOTAL
      const indices = byCategory.get(key)
      if (indices) indices.push(i)
      else byCategory.set(key, [i])
    })
    const categories = data.category ? [...byCategory.keys()] : [TOTAL]
    // Categories that are fuels or technologies take the carriers' colours and names.
    const dimension = data.category ? (query?.carriers ? "carrier" : data.category) : TOTAL
    const dense = located.length > DENSE_POINTS
    const size = (value: unknown): number => {
      const v = Array.isArray(value) ? Number(value[2]) : 0
      if (!data.value || !(largest > 0)) return POINT_PX
      return 2 * Math.max(POINT_MIN_RADIUS_PX, radiusFor(Math.abs(v), largest, PIE_MAX_RADIUS_PX))
    }
    const key =
      data.value && largest > 0
        ? sizeKey(
            legendReferences(largest, PIE_MAX_RADIUS_PX, 0, 0).circles.map(({ value }) => ({
              value,
              diameter: size([0, 0, value]),
            })),
            unit,
            palette.theme,
          )
        : null
    const legendBlock = data.category
      ? houseLegend(
          categories,
          (c) => palette.nameFor(c, dimension),
          options.width - (key?.width ?? 0),
          palette.theme,
        )
      : undefined
    reserve = Math.max(legendBlock?.height ?? 0, key?.height ?? 0)
    if (key) extra.graphic = [key.graphic]
    const radius = values.reduce(
      (m, v) => Math.max(m, size([0, 0, v]) / 2),
      data.value && largest > 0 ? 0 : POINT_PX / 2,
    )
    pad = Math.ceil(radius + INK.mark)
    series = categories.map((category): ScatterSeriesOption => ({
      type: "scatter",
      name: category,
      coordinateSystem: "geo",
      symbolSize: size,
      itemStyle: {
        color: palette.colorFor(category, dimension),
        ...(dense
          ? { borderColor: palette.theme.surface, borderWidth: DENSE_RIM_PX }
          : { borderColor: palette.theme.ink, borderWidth: INK.mark }),
      },
      emphasis: { disabled: true },
      data: (byCategory.get(category) ?? []).map((i) => {
        const { feature, at } = located[i]!
        return { name: nameOf(feature, i), value: [at[0], at[1], values[i]!] }
      }),
    }))
    extra.tooltip = itemTooltip((p) => {
      const value = data.value ? ` ${formatValue(numberAt(p, 2), unit)}` : ""
      return `${tooltipName(p.name)}${value}`
    }, palette.theme)
    if (legendBlock?.legend)
      extra.legend = {
        ...legendBlock.legend,
        right: key?.width ?? 0,
        backgroundColor: palette.theme.surface,
      }
  } else {
    const values = features.map((feature) => numberProp(feature, data.value))
    const width = lineWidths(values)
    const layer: LinesSeriesOption = {
      type: "lines",
      coordinateSystem: "geo",
      polyline: true,
      silent: false,
      emphasis: { disabled: true },
      lineStyle: { color: palette.colorFor(TOTAL, TOTAL), opacity: 0.9 },
      data: features.flatMap((feature, i) =>
        linesOf(feature).map((coords) => ({
          name: nameOf(feature, i),
          coords,
          value: values[i] ?? undefined,
          lineStyle: { width: width(values[i] ?? null) },
        })),
      ),
    }
    series = [layer]
    pad = Math.ceil(Math.max(0, ...values.map((v) => width(v))) / 2)
    extra.tooltip = itemTooltip((p) => {
      const value = numberAt(p, 0)
      return `${tooltipName(p.name)}${value === null ? "" : ` ${formatValue(value, unit)}`}`
    }, palette.theme)
  }

  const option = applyTheme(
    { geo: geoComponent(data.bbox, frame, palette.theme, reserve, pad), ...extra, series },
    palette.theme,
  )
  return {
    option,
    height: options.height ?? frameHeight(data.bbox, options.width) + reserve,
    maps,
    basemap,
  }
}
