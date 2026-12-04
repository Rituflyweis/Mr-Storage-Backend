const { LEAD_SCORE_TEMPERATURE_BANDS } = require('../config/constants')

const { warm: warmBand, hot: hotBand } = LEAD_SCORE_TEMPERATURE_BANDS

/** Fixed lead score buckets (inclusive min/max, 0–100). `50_80` / `80_100` match temperature bands. */
const LEAD_SCORE_RANGE_PRESETS = [
  { id: '0_30', label: '0-30', min: 0, max: 30 },
  { id: '30_50', label: '30-50', min: 30, max: 50 },
  {
    id: '50_80',
    label: '50-80',
    min: warmBand.min,
    max: warmBand.max,
    temperature: 'warm',
  },
  {
    id: '80_100',
    label: '80-100',
    min: hotBand.min,
    max: hotBand.max,
    temperature: 'hot',
  },
]

const LEGACY_SCORE_RANGE_PRESET_ALIASES = {
  '50_70': '50_80',
  '70_100': '80_100',
}

const PRESET_IDS = new Set(LEAD_SCORE_RANGE_PRESETS.map((p) => p.id))

const clampScore = (n) => Math.min(100, Math.max(0, n))

const parseScoreNumber = (value) => {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n)) return NaN
  return clampScore(n)
}

/**
 * Build Mongo match on `leadScoring.score` from query string params.
 *
 * Query:
 *   scoreRange = 0_30 | 30_50 | 50_80 | 80_100 | custom
 *   scoreMin, scoreMax (0–100) — used when scoreRange=custom, or when sent without scoreRange
 */
const parseLeadScoreRangeQuery = (query = {}) => {
  let rawRange = String(query.scoreRange || '').trim().toLowerCase()
  rawRange = LEGACY_SCORE_RANGE_PRESET_ALIASES[rawRange] || rawRange
  const hasMin = query.scoreMin !== undefined && query.scoreMin !== ''
  const hasMax = query.scoreMax !== undefined && query.scoreMax !== ''
  const minParsed = hasMin ? parseScoreNumber(query.scoreMin) : null
  const maxParsed = hasMax ? parseScoreNumber(query.scoreMax) : null

  if (hasMin && Number.isNaN(minParsed)) {
    return { error: 'scoreMin must be a number between 0 and 100' }
  }
  if (hasMax && Number.isNaN(maxParsed)) {
    return { error: 'scoreMax must be a number between 0 and 100' }
  }
  if (minParsed != null && maxParsed != null && minParsed > maxParsed) {
    return { error: 'scoreMin cannot be greater than scoreMax' }
  }

  const useCustom = rawRange === 'custom' || (!rawRange && (hasMin || hasMax))

  if (useCustom) {
    if (rawRange === 'custom' && !hasMin && !hasMax) {
      return { error: 'scoreRange=custom requires scoreMin and/or scoreMax' }
    }
    if (!hasMin && !hasMax) return {}
    const range = {}
    if (minParsed != null) range.$gte = minParsed
    if (maxParsed != null) range.$lte = maxParsed
    return {
      range,
      applied: {
        mode: 'custom',
        scoreMin: minParsed,
        scoreMax: maxParsed,
      },
    }
  }

  if (!rawRange) return {}

  if (!PRESET_IDS.has(rawRange)) {
    return {
      error: `Invalid scoreRange. Use one of: ${[...PRESET_IDS, 'custom'].join(', ')}`,
    }
  }

  const preset = LEAD_SCORE_RANGE_PRESETS.find((p) => p.id === rawRange)
  return {
    range: { $gte: preset.min, $lte: preset.max },
    applied: {
      mode: 'preset',
      scoreRange: preset.id,
      label: preset.label,
      scoreMin: preset.min,
      scoreMax: preset.max,
    },
  }
}

const applyLeadScoreRangeToFilter = (filter, query = {}) => {
  const parsed = parseLeadScoreRangeQuery(query)
  if (parsed.error) return parsed.error
  if (parsed.range) {
    filter['leadScoring.score'] = parsed.range
  }
  return null
}

module.exports = {
  LEAD_SCORE_RANGE_PRESETS,
  PRESET_IDS,
  parseLeadScoreRangeQuery,
  applyLeadScoreRangeToFilter,
}