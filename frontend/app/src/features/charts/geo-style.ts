/** What the ECharts compilers and the map scene share for geo figures, with no renderer import. */
import { colorRamp, radiusFor } from "@/components/map"
import type { ChartRenderResponse } from "@/lib/api/types"
import type { ChartTheme, RampName } from "@/lib/registry/chart-tokens"
import { mix } from "@/lib/registry/colour"
import { formatQuantity } from "./format"

export type Bbox = [west: number, south: number, east: number, north: number]

/** The render response fields a compiler reads, defined here so the compilers and the map scene share one list. */
export type ChartPayload = Pick<
  ChartRenderResponse,
  "definition" | "data" | "unit" | "notes" | "carriers" | "networks" | "lint" | "credit"
> &
  Partial<Pick<ChartRenderResponse, "reference" | "ordinal">>

type DataOf<K extends string> = Extract<ChartRenderResponse["data"], { kind: K }>
type PayloadOfKind<K extends string> = Omit<ChartPayload, "data"> & { data: DataOf<K> }

export type GridPayload = PayloadOfKind<"grid">
export type GeometryPayload = PayloadOfKind<"geometry">
export type GeoPayload = PayloadOfKind<"geo">

/** Stroke width in px of an ink mark. */
export const MARK_STROKE_PX = 1.15
/** The smallest radius a point is drawn with. */
export const POINT_MIN_RADIUS_PX = 3
export const PIE_MIN_RADIUS_PX = 6
export const PIE_MAX_RADIUS_PX = 28

const MIN_WIDTH = 1
const MAX_WIDTH = 6
const PLAIN_WIDTH = 2
const MIN_PAD_LON = 1.5
const MIN_PAD_LAT = 1
const PAD_SHARE = 0.15

export interface GeoScaleSpec {
  values: number[]
  unit: string | null | undefined
  /** A list gives the edges; a count asks for that many bands, even over a set `range`, else at round edges fitted to the values. */
  bands?: number | number[] | null
  range?: [number, number] | null
  /** Colour stops, light to strong, in place of viridis or red-blue. */
  ramp?: readonly string[] | null
}

export type BandPiece = {
  lt?: number
  gt?: number
  min?: number
  max?: number
  color: string
  label: string
}

export type ScaleLegend =
  | { kind: "ramp"; gradient: string; low: number; high: number }
  | { kind: "bands"; pieces: { color: string; label: string }[] }

export interface GeoScale {
  kind: "ramp" | "bands"
  low: number
  high: number
  unit: string | undefined
  colors: string[]
  /** The legend pieces with open-ended ends; null for a ramp. */
  pieces: BandPiece[] | null
  /** The colour the scale gives `value`; null where it draws nothing (outside a set range). */
  colorOf(value: number): string | null
  legend: ScaleLegend
}

/** The unit as shown: nothing for CF's dimensionless `1` or an empty one. */
export function visibleUnit(unit: string | null | undefined): string | undefined {
  const trimmed = unit?.trim()
  return trimmed && trimmed !== "1" ? trimmed : undefined
}

/** `n` colours spread evenly along `stops`. */
function spread(stops: readonly string[], n: number): string[] {
  if (stops.length < 2 || n === 1) return Array.from({ length: n }, () => stops[0] ?? "")
  return Array.from({ length: n }, (_, i) => {
    const at = (i / (n - 1)) * (stops.length - 1)
    const j = Math.min(stops.length - 2, Math.floor(at))
    return mix(stops[j]!, stops[j + 1]!, at - j)
  })
}

const BAND_SPREAD: [number, number] = [2, 98]
// The round steps a band takes (times a power of ten), and how far a step may stray from
// an n-th of the spread: narrower puts the bands where most values are, never so narrow
// that the open end bands swallow the tails.
const BAND_UNITS = [1, 2, 2.5, 5]
const BAND_STEP: [number, number] = [0.6, 1.5]
const NICE_UNITS = [1, 2, 3, 4, 5, 6, 8, 10]

const round6 = (value: number) => Math.round(value * 1e6) / 1e6

/** The `p`-th percentile of sorted values, linear between neighbours. */
function percentile(sorted: number[], p: number): number {
  const at = ((sorted.length - 1) * p) / 100
  const i = Math.floor(at)
  return sorted[i]! + (sorted[Math.min(i + 1, sorted.length - 1)]! - sorted[i]!) * (at - i)
}

/** The round steps near `raw` that print with at most one decimal, else the next nice one up. */
function bandSteps(raw: number): number[] {
  const [lo, hi] = [raw * BAND_STEP[0], raw * BAND_STEP[1]]
  const power = Math.floor(Math.log10(raw))
  const steps = [power - 1, power, power + 1].flatMap((e) =>
    BAND_UNITS.map((unit) => unit * 10 ** e).filter((step) => step >= lo && step <= hi),
  )
  const printable = steps.filter((step) => Math.abs(step * 10 - Math.round(step * 10)) < 1e-9)
  if (printable.length) return printable
  if (steps.length) return steps
  const scale = 10 ** power
  return [NICE_UNITS.find((unit) => unit * scale >= raw)! * scale]
}

/**
 * The `n - 1` inner edges of `n` bands at a round step, the two end bands open: among the
 * round steps near an n-th of the values' spread (2nd to 98th percentile) and the places
 * the bands may sit on each, the one that spreads the values most evenly over the bands.
 * A skewed field so gets its bands where its values are, not one colour over most of it.
 */
export function roundBandEdges(values: number[], n: number): number[] {
  if (n < 2) return []
  if (!values.length) return Array.from({ length: n - 1 }, (_, i) => i + 1)
  const sorted = [...values].sort((a, b) => a - b)
  const low = percentile(sorted, BAND_SPREAD[0])
  const high = percentile(sorted, BAND_SPREAD[1])
  const raw = (high - low) / n
  if (!(raw > 0))
    return Array.from({ length: n - 1 }, (_, i) => round6(low + i - (n - 1) / 2 + 0.5))
  let best: { evenness: number; step: number; edges: number[] } | null = null
  for (const step of bandSteps(raw)) {
    for (let k = Math.floor(low / step) - 1; k <= Math.ceil(high / step); k++) {
      const edges = Array.from({ length: n - 1 }, (_, i) => round6((k + i) * step))
      const held = new Array<number>(n).fill(0)
      for (const value of sorted) {
        const band = edges.findIndex((edge) => value < edge)
        held[band === -1 ? n - 1 : band]! += 1
      }
      const evenness =
        Math.round(
          -held.reduce((sum, count) => {
            const share = count / sorted.length
            return share > 0 ? sum + share * Math.log(share) : sum
          }, 0) * 100,
        ) / 100
      // A tie takes the wider step.
      if (!best || evenness > best.evenness || (evenness === best.evenness && step > best.step))
        best = { evenness, step, edges }
    }
  }
  return best!.edges
}

export function geoScale(spec: GeoScaleSpec): GeoScale {
  const { values, bands, range, ramp } = spec
  const unit = visibleUnit(spec.unit)
  let low = range ? range[0] : values.length ? values.reduce((a, b) => Math.min(a, b)) : 0
  let high = range ? range[1] : values.length ? values.reduce((a, b) => Math.max(a, b)) : 0
  const diverging = low < 0 && high > 0
  if (diverging && !range && !ramp) {
    const bound = Math.max(-low, high)
    low = -bound
    high = bound
  }
  const name = diverging ? "rdbu" : "viridis"
  const colorsOf = (n: number) => (ramp?.length ? spread(ramp, n) : colorRamp(name, n))
  if (bands !== undefined && bands !== null) {
    const label = (value: number) => formatQuantity(value, unit)
    let pieces: BandPiece[]
    let colors: string[]
    // A count over a set range splits the range evenly; without one its edges are round and fitted.
    const listed = Array.isArray(bands)
      ? bands
      : range
        ? Array.from({ length: bands + 1 }, (_, i) => low + ((high - low) * i) / bands)
        : null
    if (listed) {
      colors = colorsOf(listed.length - 1)
      const banded = colors.map((color, i) => ({
        min: listed[i]!,
        max: listed[i + 1]!,
        color,
        label: `${label(listed[i]!)} – ${label(listed[i + 1]!)}`,
      }))
      // Open-ended end pieces keep values beyond the edges on the end colours, not a renderer's out-of-range grey.
      pieces =
        banded.length > 0
          ? [
              { lt: listed[0]!, color: colors[0]!, label: `< ${label(listed[0]!)}` },
              ...banded,
              {
                gt: listed[listed.length - 1]!,
                color: colors[colors.length - 1]!,
                label: `> ${label(listed[listed.length - 1]!)}`,
              },
            ]
          : banded
    } else {
      const edges = roundBandEdges(values, bands as number)
      colors = colorsOf(edges.length + 1)
      pieces = [
        { lt: edges[0]!, color: colors[0]!, label: `< ${label(edges[0]!)}` },
        ...edges.slice(1).map((edge, i) => ({
          min: edges[i]!,
          max: edge,
          color: colors[i + 1]!,
          label: `${label(edges[i]!)} – ${label(edge)}`,
        })),
        {
          gt: edges[edges.length - 1]!,
          color: colors[colors.length - 1]!,
          label: `> ${label(edges[edges.length - 1]!)}`,
        },
      ]
    }
    return {
      kind: "bands",
      low,
      high,
      unit,
      colors,
      pieces,
      colorOf: (value) => {
        const hit = pieces.find((piece) =>
          piece.lt !== undefined
            ? value < piece.lt
            : piece.gt !== undefined
              ? value > piece.gt
              : value >= piece.min! && value <= piece.max!,
        )
        return hit?.color ?? colors[colors.length - 1] ?? ""
      },
      legend: {
        kind: "bands",
        pieces: pieces.map(({ color, label }) => ({ color, label })),
      },
    }
  }
  const colors = colorsOf(16)
  return {
    kind: "ramp",
    low,
    high,
    unit,
    colors,
    pieces: null,
    colorOf: (value) => {
      if (range && (value < low || value > high)) return null
      const t = high === low ? 0.5 : Math.min(1, Math.max(0, (value - low) / (high - low)))
      const at = t * (colors.length - 1)
      const i = Math.min(colors.length - 2, Math.floor(at))
      return mix(colors[i]!, colors[i + 1]!, at - i)
    },
    legend: {
      kind: "ramp",
      gradient: `linear-gradient(to right, ${colors.join(", ")})`,
      low,
      high,
    },
  }
}

/** A named ramp's stops in `theme`, or null for the default scale. */
export function rampStops(
  name: RampName | null | undefined,
  theme: Pick<ChartTheme, "ramps">,
): string[] | null {
  return name ? theme.ramps[name] : null
}

// ECharts' geo `aspectScale`: a degree of longitude is drawn 0.75 as wide as one of latitude.
const GEO_ASPECT = 0.75
const FRAME_MIN_PX = 320
const FRAME_MAX_PX = 640

/** The height in px that shows `bbox` at `width` without letterboxing, within bounds. */
export function frameHeight(bbox: Bbox, width: number): number {
  const [west, south, east, north] = bbox
  const lon = east - west
  const lat = north - south
  const px = lon > 0 && lat > 0 ? (width * lat) / (lon * GEO_ASPECT) : FRAME_MIN_PX
  return Math.round(Math.min(FRAME_MAX_PX, Math.max(FRAME_MIN_PX, px)))
}

/** Each class's colour: its own, else the theme's categorical palette by class index. */
export function categoryColors(
  categories: readonly { color?: string | null }[],
  theme: Pick<ChartTheme, "categorical">,
): string[] {
  const palette = theme.categorical
  return categories.map((category, i) => category.color ?? palette[i % palette.length]!)
}

/** The distance between neighbouring coordinates, the bbox span for a lone one. */
export function cellStep(coords: number[], span: number): number {
  return coords.length > 1 ? (coords[coords.length - 1]! - coords[0]!) / (coords.length - 1) : span
}

export type Feature = {
  properties?: Record<string, unknown>
  geometry?: { type?: string; coordinates?: unknown }
}

/** A feature's `name` property, else `#index`. */
export function nameOf(feature: Feature, index: number): string {
  const name = feature.properties?.name
  return typeof name === "string" || typeof name === "number" ? String(name) : `#${index}`
}

/** A finite numeric property of a feature, else null. */
export function numberProp(feature: Feature, property: string | null | undefined): number | null {
  const raw = property ? feature.properties?.[property] : undefined
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null
}

/** Line width in px by value: linear from 1 to 6 across the values, 2 for a missing value or a single level. */
export function lineWidths(values: (number | null)[]): (value: number | null) => number {
  const present = values.filter((v): v is number => v !== null)
  const low = present.length ? present.reduce((a, b) => Math.min(a, b)) : 0
  const high = present.length ? present.reduce((a, b) => Math.max(a, b)) : 0
  return (value) =>
    value === null || high === low
      ? PLAIN_WIDTH
      : MIN_WIDTH + ((value - low) / (high - low)) * (MAX_WIDTH - MIN_WIDTH)
}

/** A pie's radius in px: area-true against the largest, never under the floor. */
export function pieRadius(total: number, largest: number): number {
  return Math.max(PIE_MIN_RADIUS_PX, radiusFor(total, largest, PIE_MAX_RADIUS_PX))
}

const floor2 = (value: number) => Math.floor(value * 100) / 100
const ceil2 = (value: number) => Math.ceil(value * 100) / 100

/** The buses' extent, no margin. */
export function pieExtent(pies: GeoPayload["data"]["pies"]): Bbox {
  const lons = pies.map((pie) => pie.lon)
  const lats = pies.map((pie) => pie.lat)
  return [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)]
}

/** The buses' extent with a margin, not the whole outline. */
export function pieBbox(pies: GeoPayload["data"]["pies"]): Bbox {
  const [west, south, east, north] = pieExtent(pies)
  const padLon = Math.max(MIN_PAD_LON, (east - west) * PAD_SHARE)
  const padLat = Math.max(MIN_PAD_LAT, (north - south) * PAD_SHARE)
  return [
    floor2(west - padLon),
    floor2(south - padLat),
    ceil2(east + padLon),
    ceil2(north + padLat),
  ]
}

/** A position as degrees east and north. */
export function formatLonLat(lon: number, lat: number): string {
  return `${Math.abs(lon).toFixed(2)}°${lon < 0 ? "W" : "E"}, ${Math.abs(lat).toFixed(2)}°${lat < 0 ? "S" : "N"}`
}
