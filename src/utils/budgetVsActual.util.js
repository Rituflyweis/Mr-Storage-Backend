/** Shared budget vs actual helpers (admin + account). */

const crypto = require('crypto')
const { PRESET_KEY_TO_CANONICAL } = require('../config/budgetExpenseCategoryRegistry')

const BUDGET_PART_FIELDS = [
  'materialBudget',
  'logisticBudget',
  'productionBudget',
  'shipperBudget',
  'otherCost',
]

/** Admin Budget Planning screen (Figma) — preset category cards. */
const BUDGET_PLANNING_PRESETS = [
  {
    key: 'material',
    label: 'Material Budget',
    description: 'Estimate all material related costs for the project.',
    amountField: 'materialBudget',
  },
  {
    key: 'logistic',
    label: 'Logistic Budget',
    description: 'Estimate all logistic related cost.',
    amountField: 'logisticBudget',
  },
  {
    key: 'production',
    label: 'Production Budget',
    description: 'Estimate Production and fabrication cost.',
    amountField: 'productionBudget',
  },
  {
    key: 'shipper',
    label: 'Shipper Budget',
    description: 'Estimate shipper quotation and related costs.',
    amountField: 'shipperBudget',
  },
]

const BUDGET_PRESET_KEY_TO_FIELD = Object.fromEntries(
  BUDGET_PLANNING_PRESETS.map((p) => [p.key, p.amountField])
)
BUDGET_PRESET_KEY_TO_FIELD.other = 'otherCost'

const COST_HEAD_CATEGORY_MAP = [
  {
    head: 'Material Cost',
    categories: ['Material', 'Vendor/Freight', 'materials', 'Materials'],
    budgetField: 'materialBudget',
  },
  {
    head: 'Carrier/Freight Cost',
    categories: ['Logistics', 'Freight', 'transport', 'Transport', 'Carrier'],
    budgetField: 'logisticBudget',
  },
  {
    head: 'Manpower/Labor Cost',
    categories: ['Manpower', 'Salaries', 'Operations', 'labour', 'Labor'],
    budgetField: 'productionBudget',
  },
  {
    head: 'Equipment Cost',
    categories: ['Equipment', 'equipment'],
    budgetField: null,
  },
  {
    head: 'Subcontractor Cost',
    categories: ['Subcontractor', 'subcontractor', 'Shipper'],
    budgetField: 'shipperBudget',
  },
  {
    head: 'Miscellaneous Cost',
    categories: [
      'Miscellaneous',
      'Marketing',
      'other',
      'office',
      'utilities',
      'permits',
      'maintenance',
      'Misc',
    ],
    budgetField: 'otherCost',
  },
]

const normCategory = (value) => String(value || '').trim().toLowerCase()

const categoryInRow = (expenseCategory, row) => {
  const e = normCategory(expenseCategory)
  return row.categories.some((c) => normCategory(c) === e)
}

const normalizeCustomLines = (lines) => {
  if (!Array.isArray(lines)) return []
  const out = []
  const seen = new Set()
  for (const raw of lines) {
    if (!raw || typeof raw !== 'object') continue
    const label = String(raw.label || '').trim()
    if (!label) continue
    let key = String(raw.key || '').trim()
    if (!key) key = `custom_${crypto.randomBytes(4).toString('hex')}`
    if (seen.has(key)) continue
    seen.add(key)
    let expenseCategories = Array.isArray(raw.expenseCategories)
      ? [...new Set(raw.expenseCategories.map((c) => String(c || '').trim()).filter(Boolean))]
      : []
    if (!expenseCategories.length) expenseCategories = [label]
    out.push({
      key,
      label,
      amount: Math.max(0, Number(raw.amount) || 0),
      expenseCategories,
    })
  }
  return out
}

const sumFixedBudgetParts = (budget) =>
  BUDGET_PART_FIELDS.reduce((sum, field) => sum + (Number(budget?.[field]) || 0), 0)

const sumCustomLineBudget = (budget) =>
  (budget?.customLines || []).reduce((sum, line) => sum + (Number(line.amount) || 0), 0)

/** Fixed + custom line budgets; falls back to stored totalBudget when sum is zero. */
const resolveTotalBudget = (budget) => {
  if (!budget) return 0
  const partsSum = sumFixedBudgetParts(budget) + sumCustomLineBudget(budget)
  if (partsSum > 0) return partsSum
  return Number(budget.totalBudget) || 0
}

const computeStoredTotalBudget = (budgetLike) => {
  const fixed = BUDGET_PART_FIELDS.reduce(
    (sum, field) => sum + (Number(budgetLike?.[field]) || 0),
    0
  )
  const custom = normalizeCustomLines(budgetLike?.customLines).reduce(
    (sum, line) => sum + line.amount,
    0
  )
  return fixed + custom
}

const customClaimedCategories = (budget) => {
  const claimed = new Set()
  for (const line of budget?.customLines || []) {
    for (const c of line.expenseCategories || []) {
      claimed.add(normCategory(c))
    }
  }
  return claimed
}

const actualForCustomLine = (line, expenseByCategory) => {
  const cats = (line.expenseCategories || []).map(normCategory).filter(Boolean)
  if (!cats.length) return 0
  return expenseByCategory
    .filter((c) => cats.includes(normCategory(c._id)))
    .reduce((sum, c) => sum + (c.total || 0), 0)
}

const budgetVarianceStatus = (actual, budgetTotal) => {
  if (!budgetTotal || budgetTotal <= 0) {
    return actual > 0 ? 'Over Budget' : 'No Budget Set'
  }
  // Nothing spent yet isn't "Under Budget" (that showed -100% / "Under Budget" on every
  // project with no recorded costs).
  if (!(Number(actual) > 0)) return 'No Actuals Yet'
  if (actual > budgetTotal) return 'Over Budget'
  if (actual < budgetTotal) return 'Under Budget'
  return 'On Budget'
}

const sumExpenseCategories = (expenseByCategory) =>
  expenseByCategory.reduce((sum, row) => sum + (row.total || 0), 0)

const buildCustomBudgetRows = (budget, expenseByCategory) => {
  const lines = budget?.customLines || []
  return lines.map((line) => {
    const rowBudget = Number(line.amount) || 0
    const actual = actualForCustomLine(line, expenseByCategory)
    return {
      head: line.label,
      key: line.key,
      isCustom: true,
      budget: rowBudget,
      actual,
      variance: actual - rowBudget,
      variancePct: rowBudget > 0 ? +((((actual - rowBudget) / rowBudget) * 100).toFixed(2)) : 0,
      status: budgetVarianceStatus(actual, rowBudget),
      expenseCategories: line.expenseCategories || [],
    }
  })
}

const buildCostHeadRows = (expenseByCategory, budget) => {
  const claimedByCustom = customClaimedCategories(budget)
  const matchedCategories = new Set(
    COST_HEAD_CATEGORY_MAP.flatMap((row) => row.categories.map(normCategory))
  )
  for (const c of claimedByCustom) matchedCategories.add(c)

  const fixedRows = COST_HEAD_CATEGORY_MAP.map((row) => {
    let actual = expenseByCategory
      .filter((c) => categoryInRow(c._id, row))
      .reduce((sum, c) => sum + c.total, 0)

    if (row.head === 'Miscellaneous Cost') {
      actual += expenseByCategory
        .filter((c) => {
          const id = normCategory(c._id)
          if (claimedByCustom.has(id)) return false
          return !matchedCategories.has(id)
        })
        .reduce((sum, c) => sum + c.total, 0)
    } else {
      actual = expenseByCategory
        .filter((c) => {
          const id = normCategory(c._id)
          if (claimedByCustom.has(id)) return false
          return categoryInRow(c._id, row)
        })
        .reduce((sum, c) => sum + c.total, 0)
    }

    const rowBudget = row.budgetField ? Number(budget?.[row.budgetField]) || 0 : 0

    return {
      head: row.head,
      isCustom: false,
      budget: rowBudget,
      actual,
      variance: actual - rowBudget,
      variancePct: rowBudget > 0 ? +((((actual - rowBudget) / rowBudget) * 100).toFixed(2)) : 0,
      status: budgetVarianceStatus(actual, rowBudget),
    }
  })

  return [...fixedRows, ...buildCustomBudgetRows(budget, expenseByCategory)]
}

/** Profitability table rows for custom budget lines (expected from budget; actual from expense categories). */
/** Unified card list for Admin Budget Planning UI (presets + dynamic custom lines). */
const buildBudgetPlanningCards = (budget) => {
  const presetCards = BUDGET_PLANNING_PRESETS.map((preset) => ({
    key: preset.key,
    label: preset.label,
    description: preset.description,
    amount: Math.max(0, Number(budget?.[preset.amountField]) || 0),
    isPreset: true,
    canDelete: false,
    expenseCategories: PRESET_KEY_TO_CANONICAL[preset.key]
      ? [PRESET_KEY_TO_CANONICAL[preset.key]]
      : [],
  }))

  const otherAmount = Math.max(0, Number(budget?.otherCost) || 0)
  if (otherAmount > 0) {
    presetCards.push({
      key: 'other',
      label: 'Other Cost',
      description: 'Miscellaneous and other planned costs.',
      amount: otherAmount,
      isPreset: true,
      canDelete: false,
      expenseCategories: PRESET_KEY_TO_CANONICAL.other
        ? [PRESET_KEY_TO_CANONICAL.other]
        : [],
    })
  }

  const customCards = (budget?.customLines || []).map((line) => ({
    key: line.key,
    label: line.label,
    description: '',
    amount: Math.max(0, Number(line.amount) || 0),
    isPreset: false,
    canDelete: true,
    expenseCategories: line.expenseCategories || [],
  }))

  return [...presetCards, ...customCards]
}

const buildCustomProfitabilityRows = (budget, expenseByCategory) => {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100
  return (budget?.customLines || []).map((line) => {
    const expected = Number(line.amount) || 0
    const actual = actualForCustomLine(line, expenseByCategory)
    return {
      key: `custom:${line.key}`,
      label: line.label,
      isCustom: true,
      expected: round2(expected),
      actual: round2(actual),
      variance: round2(actual - expected),
    }
  })
}

module.exports = {
  BUDGET_PART_FIELDS,
  BUDGET_PLANNING_PRESETS,
  BUDGET_PRESET_KEY_TO_FIELD,
  COST_HEAD_CATEGORY_MAP,
  normalizeCustomLines,
  sumFixedBudgetParts,
  sumCustomLineBudget,
  computeStoredTotalBudget,
  resolveTotalBudget,
  budgetVarianceStatus,
  sumExpenseCategories,
  buildBudgetPlanningCards,
  buildCostHeadRows,
  buildCustomBudgetRows,
  buildCustomProfitabilityRows,
}
