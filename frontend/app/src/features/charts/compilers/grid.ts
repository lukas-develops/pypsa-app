/** Gridded input files: one rectangle per cell on a map frame, coloured by value through the scale. */
import type { CustomSeriesOption, CustomSeriesRenderItem, VisualMapComponentOption } from "echarts"
import { inkOn } from "@/lib/registry/colour"
import { formatQuantity } from "../format"
import {
  categoryColors,
  cellStep,
  formatLonLat,
  frameHeight,
  rampStops,
  visibleUnit,
} from "../geo-style"
import { frameMap, geoComponent, pieceScale, valueScale } from "./maps"
import { applyTheme, CHART_FONT, FONT } from "./theme"
import { escapeHtml, formatValue, itemTooltip, numberAt } from "./tooltip"
import type { Compiler, GridData } from "./types"

/** A cell at least this wide and tall in px shows its value. */
const LABEL_MIN_PX: [number, number] = [34, 16]
const LABEL_DARK = "#0b0b0b"
const LABEL_LIGHT = "#ffffff"

export const compileGrid: Compiler<"grid"> = (payload, options) => {
  const { data, definition } = payload
  const { palette } = options
  const unit = visibleUnit(payload.unit)
  const query = definition.source === "grid" ? definition.query : null
  const cells: [number, number, number][] = []
  data.values.forEach((row, j) =>
    row.forEach((value, i) => {
      if (value !== null && Number.isFinite(value)) cells.push([data.x[i]!, data.y[j]!, value])
    }),
  )
  const [west, south, east, north] = data.bbox
  const halfX = Math.abs(cellStep(data.x, east - west)) / 2
  const halfY = Math.abs(cellStep(data.y, north - south)) / 2
  // Fit the view to the cell edges: a raster's cells can reach past its window bbox.
  const fit: GridData = {
    ...data,
    bbox: [
      Math.min(west, Math.min(...data.x) - halfX),
      Math.min(south, Math.min(...data.y) - halfY),
      Math.max(east, Math.max(...data.x) + halfX),
      Math.max(north, Math.max(...data.y) + halfY),
    ],
  }
  const categories = data.categories ?? null
  const colors = categories ? categoryColors(categories, palette.theme) : []
  const scale: { visualMap: VisualMapComponentOption; reserve: number } = categories
    ? pieceScale(
        categories.map((category, i) => ({ value: i, label: category.label, color: colors[i]! })),
        palette.theme,
        2,
      )
    : valueScale({
        values: cells.map((cell) => cell[2]),
        unit,
        bands: query?.bands,
        range: query?.range,
        ramp: rampStops(query?.ramp, palette.theme),
        theme: palette.theme,
        dimension: 2,
      })
  const renderItem: CustomSeriesRenderItem = (_params, api) => {
    const x = api.value(0) as number
    const y = api.value(1) as number
    const a = api.coord([x - halfX, y - halfY])
    const b = api.coord([x + halfX, y + halfY])
    const shape = {
      x: Math.min(a[0]!, b[0]!),
      y: Math.min(a[1]!, b[1]!),
      width: Math.abs(b[0]! - a[0]!),
      height: Math.abs(b[1]! - a[1]!),
    }
    const fill = api.visual("color") as string
    const rect = { type: "rect" as const, shape, style: { fill } }
    if (categories || shape.width < LABEL_MIN_PX[0] || shape.height < LABEL_MIN_PX[1]) return rect
    // A cell large on screen says its value, as a table would.
    const text = {
      type: "text" as const,
      silent: true,
      style: {
        x: shape.x + shape.width / 2,
        y: shape.y + shape.height / 2,
        text: formatQuantity(api.value(2) as number, undefined),
        fill: inkOn(fill, LABEL_DARK, LABEL_LIGHT) ?? LABEL_DARK,
        fontFamily: CHART_FONT,
        fontSize: FONT.amount,
        align: "center" as const,
        verticalAlign: "middle" as const,
      },
    }
    return { type: "group", children: [rect, text] }
  }
  const { map, maps, basemap } = frameMap({ bbox: data.bbox, context: data.context })
  const series: CustomSeriesOption = {
    type: "custom",
    coordinateSystem: "geo",
    renderItem,
    data: cells,
    encode: { x: 0, y: 1, tooltip: 2 },
    dimensions: ["lon", "lat", "value"],
    silent: false,
  }
  const option = applyTheme(
    {
      geo: geoComponent(fit.bbox, map, palette.theme, scale.reserve),
      visualMap: scale.visualMap,
      tooltip: itemTooltip((p) => {
        const [lon, lat] = Array.isArray(p.value) ? p.value : []
        const where = formatLonLat(Number(lon), Number(lat))
        if (categories) {
          const index = numberAt(p, 2)
          const category = index === null ? undefined : categories[index]
          if (!category) throw new Error(`class index ${index} has no category`)
          return `${escapeHtml(where)} ${escapeHtml(category.label)}`
        }
        return `${escapeHtml(where)} ${formatValue(numberAt(p, 2), unit)}`
      }, palette.theme),
      series,
    },
    palette.theme,
  )
  return {
    option,
    height: options.height ?? frameHeight(fit.bbox, options.width) + scale.reserve,
    maps,
    basemap,
  }
}
