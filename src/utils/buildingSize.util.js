/**
 * Parse a free-text building size such as "30x150x10", "30' x 150' x 10'",
 * "80.5 x 120.5 + 30 x 31" or "4,500 SF" into dimensions and footprint area.
 */
const toNum = (v) => {
  const n = Number(String(v).replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

const parseBuildingSize = (input) => {
  const raw = String(input ?? '').trim()
  const empty = { raw, buildings: [], width: null, length: null, height: null, area: 0 }
  if (!raw) return empty

  // Plain area, e.g. "4500", "4,500 SF", "4500 sqft"
  const areaOnly = raw.match(/^\s*([\d,]+(?:\.\d+)?)\s*(?:sf|sq\.?\s*ft|sqft|square\s*feet)?\s*$/i)
  if (areaOnly) {
    const area = toNum(areaOnly[1]) || 0
    return { ...empty, area }
  }

  const buildings = raw
    .split(/\+|;|\band\b/i)
    .map((seg) => {
      const nums = (seg.match(/\d[\d,]*(?:\.\d+)?/g) || []).map(toNum).filter((n) => n != null)
      if (nums.length < 2) return null
      const [width, length, height = null] = nums
      return { width, length, height, area: width * length }
    })
    .filter(Boolean)

  if (!buildings.length) return empty
  const area = Math.round(buildings.reduce((sum, b) => sum + b.area, 0) * 100) / 100
  const first = buildings[0]
  return {
    raw,
    buildings,
    width: buildings.length === 1 ? first.width : null,
    length: buildings.length === 1 ? first.length : null,
    height: buildings.length === 1 ? first.height : null,
    area,
  }
}

const fmtDim = (n) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2))))

/** "30' × 150' × 10'" (+ next building) — falls back to the raw text. */
const formatBuildingSizeLabel = (parsed) => {
  if (!parsed?.buildings?.length) return parsed?.raw || ''
  return parsed.buildings
    .map((b) => [b.width, b.length, b.height].filter((n) => n != null).map((n) => `${fmtDim(n)}'`).join(' × '))
    .join(' + ')
}

module.exports = { parseBuildingSize, formatBuildingSizeLabel }
