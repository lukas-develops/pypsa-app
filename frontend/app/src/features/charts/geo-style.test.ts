import { describe, expect, it } from "vitest"
import { chartTheme } from "@/lib/registry/chart-tokens"
import {
  frameHeight,
  geoScale,
  pieBbox,
  pieRadius,
  rampStops,
  roundBandEdges,
  PIE_MAX_RADIUS_PX,
  PIE_MIN_RADIUS_PX,
} from "./geo-style"

describe("geoScale", () => {
  it("makes a diverging range symmetric", () => {
    const scale = geoScale({ values: [-2, 8], unit: "MW" })
    expect(scale.low).toBe(-8)
    expect(scale.high).toBe(8)
    expect(scale.kind).toBe("ramp")
  })

  it("gives null outside a set range", () => {
    const scale = geoScale({ values: [0, 100], unit: "MW", range: [0, 10] })
    expect(scale.colorOf(5)).not.toBeNull()
    expect(scale.colorOf(11)).toBeNull()
    expect(scale.colorOf(-1)).toBeNull()
  })

  it("keeps values beyond the band edges on the end colours", () => {
    const scale = geoScale({ values: [0, 10], unit: null, bands: [0, 5, 10] })
    expect(scale.kind).toBe("bands")
    expect(scale.colorOf(-100)).toBe(scale.colors[0])
    expect(scale.colorOf(100)).toBe(scale.colors[scale.colors.length - 1])
  })

  it("draws a named ramp from its own stops, light to strong", () => {
    const stops = rampStops("onwind", chartTheme(false))!
    const scale = geoScale({ values: [0, 10], unit: null, ramp: stops })
    expect(scale.colorOf(0)).toBe(stops[0])
    expect(scale.colorOf(10)).toBe(stops[stops.length - 1])
    expect(rampStops(null, chartTheme(false))).toBeNull()
  })

  it("turns a band count into that many round bands with open ends", () => {
    const values = Array.from({ length: 101 }, (_, i) => 12 + (i * 8) / 100)
    const scale = geoScale({ values, unit: "%", bands: 5 })
    expect(scale.colors).toHaveLength(5)
    expect(scale.legend.kind === "bands" && scale.legend.pieces.map((p) => p.label)).toEqual([
      "< 14 %",
      "14 % – 15 %",
      "15 % – 16 %",
      "16 % – 17 %",
      "> 17 %",
    ])
  })
})

describe("roundBandEdges", () => {
  it("puts the edges where a skewed field's values are", () => {
    // Most of the field at 16-19, a thin tail down to 12.
    const values = [
      ...Array.from({ length: 90 }, (_, i) => 16 + (i * 3) / 89),
      ...Array.from({ length: 10 }, (_, i) => 12 + (i * 4) / 9),
    ]
    // The edges dev's Python rule gives for the same field.
    expect(roundBandEdges(values, 5)).toEqual([15, 16, 17, 18])
  })

  it("centres bands of one around a flat field", () => {
    expect(roundBandEdges([3, 3, 3], 5)).toEqual([1.5, 2.5, 3.5, 4.5])
  })
})

describe("frameHeight", () => {
  it("follows the frame's shape within bounds", () => {
    expect(frameHeight([0, 0, 40, 10], 800)).toBe(320)
    expect(frameHeight([0, 0, 40, 20], 600)).toBe(400)
    expect(frameHeight([0, 0, 10, 40], 800)).toBe(640)
  })
})

describe("pieBbox", () => {
  it("pads a single bus by at least 1.5 degrees of longitude and 1 of latitude", () => {
    const [west, south, east, north] = pieBbox([{ bus: "a", lon: 10, lat: 50, slices: [] }])
    expect(10 - west).toBeGreaterThanOrEqual(1.5)
    expect(east - 10).toBeGreaterThanOrEqual(1.5)
    expect(50 - south).toBeGreaterThanOrEqual(1)
    expect(north - 50).toBeGreaterThanOrEqual(1)
  })
})

describe("pieRadius", () => {
  it("is floored and capped", () => {
    expect(pieRadius(0, 10)).toBe(PIE_MIN_RADIUS_PX)
    expect(pieRadius(10, 10)).toBe(PIE_MAX_RADIUS_PX)
  })
})
