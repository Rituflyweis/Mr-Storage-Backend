const { LEAD_SCORE_TEMPERATURE_BANDS } = require('../config/constants')

/** Same 10 fields Sam checks for requirementsComplete / projectClarity. */
const LEAD_SCORING_REQUIRED_FIELDS = [
  { key: 'buildingType', label: 'Building type', example: 'warehouse, garage, PEMB' },
  { key: 'sizeSqft', label: 'Size / sqft', example: '50×100, 5000 sqft' },
  { key: 'location', label: 'Location', example: 'city, state, site address' },
  { key: 'roofType', label: 'Roof type', example: 'gable, single-slope' },
  { key: 'wallType', label: 'Wall type', example: 'metal, insulated panel' },
  { key: 'insulation', label: 'Insulation', example: 'R-value, yes/no' },
  { key: 'doorsWindows', label: 'Doors / windows', example: 'counts or sizes' },
  { key: 'timeline', label: 'Timeline', example: 'start month or “within 3 months”' },
  { key: 'budget', label: 'Budget', example: 'amount or approved range' },
  {
    key: 'decisionMaker',
    label: 'Decision maker',
    example: '“I’m the owner” or influencer named',
  },
]

/**
 * AI lead score model (Sam chat re-score). Max 100 across five dimensions.
 * @see src/services/ai/scoring.service.js
 */
const LEAD_SCORING_DIMENSIONS = [
  {
    key: 'projectSize',
    label: 'Project size',
    maxPoints: 25,
    tiers: [
      { points: '25', meaning: 'Large commercial / industrial' },
      { points: '15', meaning: 'Medium commercial' },
      { points: '8', meaning: 'Small / residential' },
      { points: '0', meaning: 'Unclear or not discussed' },
    ],
  },
  {
    key: 'budgetSignals',
    label: 'Budget signals',
    maxPoints: 25,
    tiers: [
      { points: '25', meaning: 'Budget approved or funded' },
      { points: '15', meaning: 'Budget range mentioned' },
      { points: '8', meaning: 'Asking for an estimate only' },
      { points: '3', meaning: 'Price shopping / very early' },
    ],
  },
  {
    key: 'timeline',
    label: 'Timeline',
    maxPoints: 20,
    tiers: [
      { points: '20', meaning: 'Start within 1 month' },
      { points: '15', meaning: '1–3 months' },
      { points: '10', meaning: '3–6 months' },
      { points: '3', meaning: 'Just exploring / no date' },
    ],
  },
  {
    key: 'decisionMaker',
    label: 'Decision maker',
    maxPoints: 15,
    tiers: [
      { points: '15', meaning: 'Decision maker confirmed' },
      { points: '8', meaning: 'Influencer, not final approver' },
      { points: '3', meaning: 'Unclear' },
    ],
  },
  {
    key: 'projectClarity',
    label: 'Project clarity',
    maxPoints: 15,
    tiers: [
      { points: '15', meaning: 'All 10 required fields stated by customer in chat' },
      { points: '10', meaning: 'Most fields covered' },
      { points: '5', meaning: 'Some detail' },
      { points: '0', meaning: 'Vague' },
    ],
    requiredFields: LEAD_SCORING_REQUIRED_FIELDS,
  },
]

const LEAD_SCORE_TEMPERATURE_DISPLAY = [
  {
    id: 'cold',
    label: 'Cold',
    ...LEAD_SCORE_TEMPERATURE_BANDS.cold,
    colorHint: 'blue',
  },
  {
    id: 'warm',
    label: 'Warm',
    ...LEAD_SCORE_TEMPERATURE_BANDS.warm,
    colorHint: 'amber',
  },
  {
    id: 'hot',
    label: 'Hot',
    ...LEAD_SCORE_TEMPERATURE_BANDS.hot,
    colorHint: 'red',
  },
]

/**
 * Detailed rubric per list filter band. Composite score = Sam’s 0–100 integer
 * (informed by breakdown; not a strict sum, but tiers below describe typical mixes).
 */
const LEAD_SCORE_RANGE_DETAIL = {
  '0_30': {
    title: 'Score 0–30',
    summary:
      'Low priority: not scored yet, very early chat, or mostly “tire-kicker” signals.',
    compositeScore: { min: 0, max: 30 },
    temperature: { id: 'cold', label: 'Cold', scoreMin: 0, scoreMax: 49 },
    typicalDimensionPoints: {
      projectSize: '0–8 (unclear or small/residential only)',
      budgetSignals: '0–8 (estimate ask or price shopping at 3)',
      timeline: '0–3 (exploring, no date)',
      decisionMaker: '0–3 (unclear)',
      projectClarity: '0–5 (vague or only 1–2 details)',
    },
    requiredFieldsInChat: 'Usually 0–3 of 10 — requirementsComplete is false',
    customerUsuallySaid: [
      'First message, contact info, or “how much does it cost?”',
      'Maybe one of: building type, rough size, or city — not all',
      'Questions about price per sqft without scope',
    ],
    customerUsuallyNotSaid: [
      'Approved budget or serious budget range',
      'Firm start date (month/quarter)',
      'Roof, walls, insulation, openings in any detail',
      'Confirmation they control the decision',
    ],
    exampleBreakdowns: [
      '0+0+0+0+0 → score 0 (default, chat never rescored)',
      '8+3+3+3+0 → ~17 (small idea, price shopping, exploring)',
      '0+8+3+3+5 → ~19 (estimate only, minimal specs)',
      '8+8+10+3+5 → ~34 would be 30–50 band — not this pill',
    ],
    salesGuidance: 'Automate nurture; gather missing 10 fields before quoting heavy.',
  },
  '30_50': {
    title: 'Score 30–50',
    summary:
      'Early qualified interest: real project hinted, but budget/timeline/authority still weak.',
    compositeScore: { min: 30, max: 50 },
    temperature: { id: 'cold', label: 'Cold', scoreMin: 30, scoreMax: 49 },
    typicalDimensionPoints: {
      projectSize: '8–15 (small to medium commercial stated)',
      budgetSignals: '3–15 (shopping at 3, estimate at 8, or soft range at 15)',
      timeline: '3–10 (exploring to 3–6 months)',
      decisionMaker: '3–8 (unclear or influencer)',
      projectClarity: '5–10 (some to most fields — rarely all 10)',
    },
    requiredFieldsInChat: 'Often 4–6 of 10 — requirementsComplete stays false',
    customerUsuallySaid: [
      'Building type + approximate size or dimensions',
      'Location (city/state) and use case',
      '“Send me a quote” / ballpark request',
      'Rough timing (“this year”, “in a few months”)',
    ],
    customerUsuallyNotSaid: [
      'Budget approved or tight range committed',
      'Start within 1–3 months with confidence',
      'Final decision maker on the thread',
      'Full envelope: roof, walls, insulation, door/window counts',
    ],
    exampleBreakdowns: [
      '8+8+10+3+5 = 34 (small/medium, estimate, 3–6 mo, unclear DM)',
      '15+3+10+8+10 = 46 (medium job, shopping, influencer, decent specs)',
      '8+15+3+3+10 = 39 (range mentioned but timeline vague)',
    ],
    salesGuidance: 'Confirm budget, timeline, and decision maker; complete specs before proposal.',
  },
  '50_80': {
    title: 'Score 50–80',
    summary:
      'Strong lead: multiple rubric dimensions in mid/high tiers; ready for active sales work.',
    compositeScore: { min: 50, max: 80 },
    temperature: {
      id: 'warm',
      label: 'Warm',
      scoreMin: 50,
      scoreMax: 79,
      note: 'Score 80 is hot temperature but included in this filter pill (50–80 UI band).',
    },
    typicalDimensionPoints: {
      projectSize: '15–25 (medium to large commercial)',
      budgetSignals: '8–25 (estimate plus range, or approved budget)',
      timeline: '10–20 (3–6 months up to within 1 month)',
      decisionMaker: '8–15 (influencer or confirmed)',
      projectClarity: '10–15 (most or all 10 fields)',
    },
    requiredFieldsInChat: 'Often 7–9 of 10 — may approach requirementsComplete',
    customerUsuallySaid: [
      'Clear dimensions / sqft and building type',
      'Location and delivery/install context',
      'Budget range or financing path discussed seriously',
      'Target month/quarter or “within 1–3 months”',
      'Several of roof, walls, insulation, doors/windows',
      'Who decides (owner, GM, or named influencer)',
    ],
    customerUsuallyNotSaid: [
      'Everything needed for requirementsComplete=true (Sam still flags gaps)',
      'Sometimes still missing approved budget if score driven by size + timeline',
    ],
    exampleBreakdowns: [
      '15+15+15+8+10 = 63 (medium, range, 1–3 mo, influencer)',
      '25+8+20+15+10 = 78 (large job, estimate only but urgent timeline + DM)',
      '15+25+10+8+15 = 73 (approved budget, good clarity)',
    ],
    salesGuidance: 'Priority follow-up, quote, and close gaps on the remaining required fields.',
  },
  '80_100': {
    title: 'Score 80–100',
    summary:
      'Hot pursuit: high intent — budget, urgency, authority, and clarity align.',
    compositeScore: { min: 80, max: 100 },
    temperature: { id: 'hot', label: 'Hot', scoreMin: 80, scoreMax: 100 },
    typicalDimensionPoints: {
      projectSize: '15–25 (medium to large; large commercial on top scores)',
      budgetSignals: '15–25 (range minimum; approved at high end)',
      timeline: '15–20 (1–3 months or within 1 month)',
      decisionMaker: '15 (confirmed decision maker)',
      projectClarity: '10–15 (most or all 10 fields explicit)',
    },
    requiredFieldsInChat:
      'Typically 9–10 of 10 — requirementsComplete often true or one gap',
    customerUsuallySaid: [
      'Approved budget, PO path, or explicit financed range',
      'Near-term start (this month or next 1–3 months)',
      'Customer confirms they decide (owner / authorized signer)',
      'Concrete specs: size, location, roof, walls, insulation, openings',
      'Sam can summarize project in one sentence with few unknowns',
    ],
    customerUsuallyNotSaid: [
      'Vague “just looking” with no date',
      'Refusal to discuss budget or decision process',
    ],
    exampleBreakdowns: [
      '25+25+20+15+15 = 100 (all top tiers)',
      '15+25+15+15+12 ≈ 82 (approved budget, confirmed DM, strong clarity)',
      '25+15+20+15+10 = 85 (large project, range + urgent timeline)',
    ],
    salesGuidance: 'Immediate owner attention: proposal, call, and close.',
  },
}

/** Short hover lines derived from detail (tooltips). */
const LEAD_SCORE_RANGE_HOVER = Object.fromEntries(
  Object.entries(LEAD_SCORE_RANGE_DETAIL).map(([id, d]) => [
    id,
    {
      title: d.title,
      summary: d.summary,
      signals: [
        d.requiredFieldsInChat,
        ...d.customerUsuallySaid.slice(0, 2),
      ],
      temperatureNote: `${d.temperature.label} (${d.temperature.scoreMin}–${d.temperature.scoreMax}${
        d.temperature.note ? `; ${d.temperature.note}` : ''
      })`,
    },
  ]),
)

const LEAD_SCORING_RULES_SUMMARY = {
  source: 'ai_chat_rescore',
  engine: 'Sam (Anthropic)',
  scoreField: 'leadScoring.score',
  scoreMin: 0,
  scoreMax: 100,
  unscoredDefault: 0,
  unscoredNote:
    'Leads keep score 0 until Sam rescores after chat; they appear in the 0–30 filter until then.',
  manualTemperatureField: 'leadScoring.temperatureManual',
  breakdownField: 'leadScoring.scoreBreakdown',
  requirementsCompleteField: 'requirementsComplete (per score JSON, not stored on Lead unless mapped)',
  requiredFields: LEAD_SCORING_REQUIRED_FIELDS,
  dimensions: LEAD_SCORING_DIMENSIONS,
  temperatureBands: LEAD_SCORE_TEMPERATURE_DISPLAY,
  scoreRangeDetails: LEAD_SCORE_RANGE_DETAIL,
}

const attachHoverToPreset = (preset) => {
  const hover = LEAD_SCORE_RANGE_HOVER[preset.id] || {}
  const detail = LEAD_SCORE_RANGE_DETAIL[preset.id] || {}
  return {
    ...preset,
    hoverTitle: hover.title || preset.label,
    hoverSummary: hover.summary || '',
    hoverSignals: hover.signals || [],
    hoverTemperatureNote: hover.temperatureNote || '',
    hoverDetail: detail,
  }
}

module.exports = {
  LEAD_SCORING_REQUIRED_FIELDS,
  LEAD_SCORING_DIMENSIONS,
  LEAD_SCORE_TEMPERATURE_DISPLAY,
  LEAD_SCORE_RANGE_DETAIL,
  LEAD_SCORE_RANGE_HOVER,
  LEAD_SCORING_RULES_SUMMARY,
  attachHoverToPreset,
}