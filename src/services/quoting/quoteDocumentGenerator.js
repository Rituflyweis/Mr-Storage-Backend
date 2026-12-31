/** Quote / SOW / contract HTML + PDF generation — port of HTML renderQuote / renderSOW / renderAssembled */

const CONTRACT_TEXT = require('./contractText')
const { getStoragePricingSummaryLines } = require('./storagePricingEngine')
const { normalizePembAddOns, sumPembAddOnTotals } = require('./pembAddOns')
const { computeStaircase } = require('./staircase')
const {
  coalesceConcrete,
  computeConcreteAddon,
  computeInsulationAddon,
} = require('./addonPricing')
const {
  computeDeposit,
  computeMilestones,
  depositTermsToMilestoneRows,
  syncDepositIntoMilestoneRows,
} = require('./depositMilestoneEngine')
const {
  getCompanyInfo,
  getLogoHtml,
  companySubline,
} = require('./companyInfo')
const { computePembSalesTax, computeStorageSalesTax } = require('./salesTaxLookup')

/** Merge tax flags/rate from body + fullQuote; compute amount when FE sends rate only. */
const resolveDocumentSalesTax = (payload = {}, { pricing, insulation, full, storagePricing } = {}) => {
  const fromPayload = payload.salesTax && typeof payload.salesTax === 'object' ? payload.salesTax : {}
  const fromFull = full?.salesTax && typeof full.salesTax === 'object' ? full.salesTax : {}
  const fromStorage =
    storagePricing?.salesTax && typeof storagePricing.salesTax === 'object'
      ? storagePricing.salesTax
      : {}

  const includeOff =
    fromPayload.include === false ||
    fromPayload.includeTax === false ||
    payload.includeTax === false
  const includeOn =
    fromPayload.include === true ||
    fromPayload.includeTax === true ||
    payload.includeTax === true ||
    fromFull.include === true ||
    fromFull.includeTax === true ||
    Number(fromFull.amount) > 0

  const rate = Number(
    fromPayload.rate ??
      fromPayload.taxRate ??
      payload.taxRate ??
      fromFull.rate ??
      fromFull.taxRate ??
      fromStorage.rate ??
      0,
  )

  const taxOpts = {
    ...fromFull,
    ...fromStorage,
    ...fromPayload,
    rate,
    include: includeOff ? false : includeOn ? true : fromPayload.include !== false,
  }

  if (storagePricing) {
    const computed = computeStorageSalesTax(storagePricing, taxOpts)
    if (computed.amount > 0) return computed
    const legacyAmt = Number(fromStorage.amount ?? fromPayload.amount ?? fromFull.amount) || 0
    if (legacyAmt > 0 && rate > 0) {
      return { ...computed, rate, amount: legacyAmt, include: true }
    }
    return computed
  }

  const computed = computePembSalesTax(pricing || {}, insulation || {}, taxOpts)
  if (computed.amount > 0) return computed
  const legacyAmt = Number(fromPayload.amount ?? fromFull.amount) || 0
  if (legacyAmt > 0 && rate > 0) {
    return { ...computed, rate, amount: legacyAmt, include: true }
  }
  return computed
}

/** Resolve staircase from fullQuote / multiStory / top-level body (FE field aliases). */
const resolveStaircase = (full = {}, payload = {}) => {
  const raw =
    full.staircase ||
    payload.staircase ||
    payload.multiStory ||
    payload.quoteControls?.staircase ||
    null
  if (!raw || typeof raw !== 'object') {
    return { count: 0, unitCost: 35000, staircaseSell: 0, stories: null, include: false }
  }
  return computeStaircase(raw)
}

const QUOTE_STYLES = `
.quote-output{background:#fff;color:#111;border-radius:8px;padding:32px;margin-bottom:14px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}
.q-logo-bar{display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:20px;padding-bottom:16px;border-bottom:3px solid #1e3a8a;gap:16px;}
.q-logo-sm{font-size:26px;font-weight:900;color:#1a1a1a;letter-spacing:-0.5px;font-family:Arial Black,Arial,sans-serif;padding:4px 6px 4px 0;display:inline-flex;align-items:center;}
.q-logo-mat{font-size:26px;font-weight:900;color:#fff;background:#2176c7;padding:4px 12px;display:inline-flex;align-items:center;letter-spacing:-0.5px;font-family:Arial Black,Arial,sans-serif;}
.q-logo-sub{font-size:10px;color:#64748b;margin-top:3px;line-height:1.5;}
.q-header-right{text-align:right;flex-shrink:0;}
.q-co-name{font-size:13px;font-weight:700;color:#111;}
.q-co-detail{font-size:11px;color:#64748b;line-height:1.6;}
.q-doc-info{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:20px;background:#f8fafc;padding:14px;border-radius:6px;}
.q-field label{font-size:10px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em;}
.q-field p{font-size:13px;font-weight:600;color:#111;margin-top:2px;}
.q-price-box{background:#1e3a8a;color:#fff;padding:20px;border-radius:8px;text-align:center;margin:20px 0;}
.q-price-label{font-size:11px;color:#93c5fd;margin-bottom:4px;text-transform:uppercase;letter-spacing:.08em;}
.q-price-val{font-size:36px;font-weight:900;letter-spacing:-1px;}
.q-price-sf{font-size:12px;color:#93c5fd;margin-top:4px;}
.q-section{margin-bottom:16px;}
.q-section-title{font-size:11px;font-weight:700;color:#1e3a8a;text-transform:uppercase;letter-spacing:.08em;border-bottom:1px solid #e2e8f0;padding-bottom:4px;margin-bottom:8px;}
.q-two-col{display:grid;grid-template-columns:1fr 1fr;gap:16px;}
.q-list{margin:0;padding-left:16px;} .q-list li{font-size:12px;color:#374151;line-height:1.7;}
.q-list li::marker{color:#1e3a8a;} .q-exc li::marker{color:#dc2626;}
.q-breakdown table{width:100%;border-collapse:collapse;font-size:12px;}
.q-breakdown td{padding:5px 8px;border-bottom:1px solid #f1f5f9;}
.q-breakdown .q-total-row td{font-weight:700;font-size:13px;color:#1e3a8a;border-top:2px solid #1e3a8a;border-bottom:none;}
.q-breakdown .q-sub-row td{color:#64748b;}
.q-sign{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-top:20px;padding-top:16px;border-top:1px solid #e2e8f0;}
.q-sign-block p{font-size:12px;color:#64748b;margin-top:4px;}
.q-sign-block strong{font-size:13px;color:#111;}
.q-sign-line{border-bottom:1px solid #94a3b8;margin-top:24px;margin-bottom:4px;}
.page-break{page-break-after:always;margin-bottom:32px;}
.drawing-page{page-break-before:always;page-break-inside:avoid;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:85vh;}
.drawing-page img{max-width:100%;max-height:82vh;border:1px solid #e2e8f0;border-radius:4px;}
@media print{.page-break{page-break-after:always;}}
`

const companyOf = (payload = {}) => getCompanyInfo(payload)

const fmtMoney = (n) => '$' + Math.round(Number(n) || 0).toLocaleString()
const fmtDate = (d = new Date()) =>
  d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })

const scopeDesc = (scope) => {
  const s = String(scope || 'both').toLowerCase()
  if (s === 'supply') return 'Pre-Engineered Metal Building Supply & Delivery Only'
  if (s === 'install') return 'Installation Only'
  return 'Pre-Engineered Metal Building Supply, Delivery & Installation'
}

const finishLabel = (steelFinish, payload = {}) => {
  const raw = String(
    steelFinish ||
      payload.steelFinish ||
      payload.finishType ||
      payload.finish ||
      payload.quoteControls?.steelFinish ||
      'red-iron',
  ).toLowerCase()
  if (raw.includes('galv') || raw === 'z' || raw === 'zinc') return 'galvanized'
  return 'red iron (red oxide primer)'
}

const finishShortLabel = (steelFinish, payload = {}) => {
  const full = finishLabel(steelFinish, payload)
  return full.startsWith('galvanized') ? 'Galvanized' : 'Red Iron'
}

const isStoragePayload = (payload = {}) =>
  payload.jobType === 'Storage' ||
  payload.storagePricingResult ||
  payload.storagePricing ||
  payload.storageData?.buildings?.length

/** Recompute milestone $ against current grand so schedule always adds up (pct + deposit). */
const resolveMilestoneContext = (payload = {}, grandTotal = 0) => {
  let milestoneRows =
    payload.milestoneSchedule ||
    payload.milestones ||
    payload.milestone?.rows ||
    []
  if (!Array.isArray(milestoneRows)) milestoneRows = []

  if (payload.depositTerms) {
    const d = computeDeposit({
      grand: grandTotal || payload.depositTerms.grand,
      pct: payload.depositTerms.pct,
      flat: payload.depositTerms.flat,
    })
    milestoneRows = syncDepositIntoMilestoneRows(milestoneRows, d, {
      flat: payload.depositTerms.flat,
    })
  } else if (!milestoneRows.length) {
    milestoneRows = depositTermsToMilestoneRows(payload.depositTerms, grandTotal)
  }

  const milestones =
    Array.isArray(milestoneRows) && milestoneRows.length
      ? computeMilestones({ grand: grandTotal, rows: milestoneRows })
      : null
  return {
    milestones,
    milestoneNote: payload.milestoneNote || '',
    depositTerms: payload.depositTerms || null,
  }
}

const buildQuoteContext = (payload = {}) => {
  const customer = payload.customer || {}
  const storagePricing = payload.storagePricingResult || payload.storagePricing
  const isStorage = isStoragePayload(payload)

  if (isStorage && storagePricing) {
    const sf = storagePricing.totalSqft || payload.squareFootage || 0
    const grandTotal = Math.round(
      storagePricing.grandTotal ?? payload.grandTotal ?? payload.totalSell ?? 0,
    )
    const ms = resolveMilestoneContext(payload, grandTotal)
    return {
      cust: customer.name || payload.leadCompanyName || 'Customer',
      addr: customer.address || payload.streetAddress || '',
      loc: customer.location || payload.cityStateZip || 'TBD',
      email: customer.email || payload.customerEmail || '',
      size: payload.buildingSize || (sf > 0 ? `${Number(sf).toLocaleString()} SF` : 'Size per drawings'),
      today: fmtDate(payload.quoteDate ? new Date(payload.quoteDate) : new Date()),
      exp: fmtDate(new Date(Date.now() + 15 * 864e5)),
      res: { jobType: 'Storage', sf, scope: 'both' },
      storagePricing,
      storageData: payload.storageData || {},
      concrete: coalesceConcrete(
        payload.concrete || payload.concreteAddon,
        storagePricing.concrete,
      ),
      insulation: storagePricing.insulation || payload.insulation || {},
      salesTax: resolveDocumentSalesTax(payload, { storagePricing }),
      grandTotal,
      grandSF: sf > 0 ? (grandTotal / sf).toFixed(2) : storagePricing.pricePerSf || '0',
      sf,
      additionalInfo: payload.additionalInfo || '',
      ...ms,
      isStorage: true,
    }
  }

  const full = payload.fullQuote || payload.fullQuoteResult || {}
  // Live recompute fields (top-level) must win over nested fullQuote — FE often keeps a
  // stale fullQuote while sending a fresh pricingResult after Recompute.
  const topPricing = payload.pricingResult || payload.pricing || null
  const fullPricing = full.pricing || null
  const res = topPricing || fullPricing || {}
  // FE often sends concrete: { include, appliedSell, thickness: null, psi: null } after
  // "Apply to Quote" — coalesce with fullQuote.concrete and default 6" / 4000 PSI.
  const sfForAddons = Number(res.sf || payload.squareFootage || payload.sf || 0) || 0
  let concrete = coalesceConcrete(
    payload.concrete || payload.concreteAddon,
    full.concrete,
  )
  if (concrete.include !== false && !Number(concrete.appliedSell) && sfForAddons > 0) {
    concrete = computeConcreteAddon(concrete, sfForAddons)
  }

  let insulation = {
    ...(full.insulation && typeof full.insulation === 'object' ? full.insulation : {}),
    ...(payload.insulation || payload.insulationAddon || {}),
  }
  const bodyIns = payload.insulation || payload.insulationAddon
  if (
    bodyIns?.include === false &&
    !Number(bodyIns.appliedSell) &&
    full.insulation &&
    (full.insulation.include === true || Number(full.insulation.appliedSell) > 0)
  ) {
    insulation = { ...full.insulation }
  }
  if (insulation.include !== false && !Number(insulation.appliedSell) && sfForAddons > 0) {
    insulation = computeInsulationAddon(insulation, sfForAddons)
  }

  const salesTax = resolveDocumentSalesTax(payload, {
    pricing: res,
    insulation,
    full,
  })

  // Prefer non-empty add-on lists — empty [] on fullQuote used to shadow payload.pembAddOns
  // (which is why Options & Add-ons only appeared after save when fullQuote was recomputed).
  const rawAddOns =
    Array.isArray(payload.pembAddOns) && payload.pembAddOns.length
      ? payload.pembAddOns
      : Array.isArray(full.pembAddOns) && full.pembAddOns.length
        ? full.pembAddOns
        : Array.isArray(payload.quoteControls?.pembAddOns)
          ? payload.quoteControls.pembAddOns
          : []
  const pembAddOns = normalizePembAddOns(rawAddOns)
  const summedAddOnTotals = sumPembAddOnTotals(pembAddOns)
  // Never trust cached fullQuote.pembAddOnTotals when line items exist — stale totals (e.g. $625)
  // shadow live rows (e.g. $6,250) until the next compute/save.
  const pembAddOnTotals =
    pembAddOns.length > 0
      ? summedAddOnTotals
      : full.pembAddOnTotals && Number(full.pembAddOnTotals.sell) > 0
        ? full.pembAddOnTotals
        : summedAddOnTotals

  const concSell =
    concrete && concrete.include !== false && Number(concrete.appliedSell) > 0
      ? Number(concrete.appliedSell)
      : 0
  const insulSell =
    insulation && insulation.include !== false && Number(insulation.appliedSell) > 0
      ? Number(insulation.appliedSell)
      : 0
  const taxAmt = Number(salesTax?.amount) || 0
  const addOnSell = Number(pembAddOnTotals?.sell) || 0
  const buildingSell = Number(res.totSell) || 0
  // totSell already includes pembDrawings — do not add drawings again.
  const scopeKey = String(res.scope || payload.scope || 'both').toLowerCase()
  const staircase = resolveStaircase(full, payload)
  const stairSell =
    scopeKey === 'install' ? 0 : staircase.include ? Number(staircase.staircaseSell) || 0 : 0

  // totSell already includes drawings; rebuild building+addons when nested fullQuote.pricing is stale.
  const recomputed = Math.round(
    buildingSell + concSell + insulSell + taxAmt + addOnSell + stairSell,
  )
  const pricingDrift =
    topPricing &&
    fullPricing &&
    Math.abs(Number(topPricing.totSell || 0) - Number(fullPricing.totSell || 0)) > 1
  const bodyGrand =
    payload.grandTotal != null && Number.isFinite(Number(payload.grandTotal))
      ? Math.round(Number(payload.grandTotal))
      : null
  const fullGrand =
    full.grandTotal != null && Number.isFinite(Number(full.grandTotal))
      ? Math.round(Number(full.grandTotal))
      : null

  let grandTotal
  if (topPricing && recomputed) {
    // Live Recompute: never freeze on a stale body.grandTotal (common when estimateId is also sent).
    // Only keep body/full grand when it still matches the live building math.
    if (bodyGrand != null && Math.abs(bodyGrand - recomputed) <= 1) {
      grandTotal = bodyGrand
    } else if (fullGrand != null && Math.abs(fullGrand - recomputed) <= 1) {
      grandTotal = fullGrand
    } else {
      grandTotal = recomputed
    }
  } else if (pricingDrift) {
    grandTotal = recomputed || buildingSell
  } else if (bodyGrand != null) {
    grandTotal = bodyGrand
  } else if (fullGrand != null) {
    grandTotal = fullGrand
    if ((addOnSell > 0 || stairSell > 0) && grandTotal + 1 < recomputed) {
      grandTotal = recomputed
    }
  } else if (payload.totalSell != null && Number.isFinite(Number(payload.totalSell))) {
    grandTotal = Math.round(Number(payload.totalSell))
  } else {
    grandTotal = recomputed || buildingSell
  }

  // Change-order revised contract total wins over live BOM recompute on final contracts.
  if (
    payload.revisedContractTotal != null &&
    Number.isFinite(Number(payload.revisedContractTotal))
  ) {
    grandTotal = Math.round(Number(payload.revisedContractTotal))
  }

  const sf = res.sf || payload.squareFootage || 0
  const grandSF =
    sf > 0
      ? (grandTotal / sf).toFixed(2)
      : res.sfPrice != null && Number.isFinite(Number(res.sfPrice))
        ? Number(res.sfPrice).toFixed(2)
        : null
  const steelFinish = res.steelFinish || payload.steelFinish || payload.finishType || 'red-iron'

  const ms = resolveMilestoneContext(payload, grandTotal)

  return {
    cust: customer.name || payload.leadCompanyName || 'Customer',
    addr: customer.address || payload.streetAddress || '',
    loc: customer.location || payload.cityStateZip || 'TBD',
    email: customer.email || payload.customerEmail || '',
    size: payload.buildingSize || `${Number(sf).toLocaleString()} SF`,
    today: fmtDate(payload.quoteDate ? new Date(payload.quoteDate) : new Date()),
    exp: fmtDate(new Date(Date.now() + 15 * 864e5)),
    res: { ...res, steelFinish, pembDrawings: Number(res.pembDrawings) || 0 },
    concrete,
    insulation,
    salesTax,
    grandTotal,
    grandSF,
    sf,
    steelFinish,
    finishLabel: finishLabel(steelFinish, payload),
    finishShort: finishShortLabel(steelFinish, payload),
    additionalInfo: payload.additionalInfo || '',
    pembAddOns,
    pembAddOnTotals,
    staircase,
    stairSell,
    ...ms,
    originalContractValue:
      payload.originalContractValue != null ? Number(payload.originalContractValue) : null,
    revisedContractTotal:
      payload.revisedContractTotal != null ? Number(payload.revisedContractTotal) : null,
    isStorage: false,
  }
}

const renderMilestoneScheduleSection = (ctx) => {
  const m = ctx.milestones
  if (!m || !Array.isArray(m.rows) || !m.rows.length) return ''
  const rows = m.rows
    .map((r, i) => {
      const pctLabel =
        r.type === 'pct' && r.pct != null ? ` (${r.pct}%)` : ''
      return `<tr class="q-sub-row">
        <td style="width:36px;color:#7c3aed;font-weight:700;">${i + 1}</td>
        <td>${r.label || `Milestone ${i + 1}`}${pctLabel}</td>
        <td style="text-align:right;font-weight:700;">${fmtMoney(r.amount)}</td>
      </tr>`
    })
    .join('')
  const remainingRow =
    m.remaining !== 0
      ? `<tr class="q-sub-row" style="color:#92400e;">
          <td>—</td>
          <td style="font-weight:700;">Unscheduled Balance</td>
          <td style="text-align:right;font-weight:800;">${fmtMoney(m.remaining)}</td>
        </tr>`
      : ''
  return `
    <div class="q-section" style="margin-top:18px;">
      <div class="q-section-title" style="color:#7c3aed;">Milestone Payment Schedule</div>
      <div class="q-breakdown"><table>
        <tr style="background:#f5f3ff;">
          <td style="font-size:10px;font-weight:700;color:#7c3aed;text-transform:uppercase;">#</td>
          <td style="font-size:10px;font-weight:700;color:#7c3aed;text-transform:uppercase;">Description</td>
          <td style="font-size:10px;font-weight:700;color:#7c3aed;text-transform:uppercase;text-align:right;">Amount Due</td>
        </tr>
        ${rows}
        ${remainingRow}
        <tr class="q-total-row" style="color:#7c3aed;">
          <td colspan="2">Total Scheduled (${m.pct}% of contract)</td>
          <td style="text-align:right;">${fmtMoney(m.scheduled)}</td>
        </tr>
      </table></div>
      ${ctx.milestoneNote ? `<p style="font-size:11px;color:#64748b;margin-top:8px;"><strong>Notes:</strong> ${ctx.milestoneNote}</p>` : ''}
    </div>`
}

const generateStorageQuoteHtml = (payload = {}) => {
  const ctx = buildQuoteContext(payload)
  const sp = ctx.storagePricing || {}
  const buildings = sp.buildings || ctx.storageData?.buildings || []
  const { grandTotal, grandSF, sf } = ctx
  const custFull = ctx.addr
    ? `${ctx.cust}<br><span style="font-weight:400;font-size:11px;color:#64748b;">${ctx.addr}<br>${ctx.loc}</span>`
    : ctx.cust

  const bldRows = buildings
    .map((b) => {
      const sell = b.sell ?? Math.round((b.cogs || 0) * (1 + (b.markup || 0) / 100))
      return `<tr style="border-bottom:1px solid #f1f5f9;">
        <td style="padding:6px 8px;font-weight:600;">${b.name || 'Building'}</td>
        <td style="padding:6px 8px;text-align:center;">${b.width || 0}' × ${b.length || 0}' × ${b.loEave || 0}' eave</td>
        <td style="padding:6px 8px;text-align:center;">${b.slope || ''}</td>
        <td style="padding:6px 8px;text-align:center;">${Number(b.sqft || 0).toLocaleString()} SF</td>
        <td style="padding:6px 8px;text-align:center;">Screw-Down</td>
        <td style="padding:6px 8px;text-align:right;font-weight:700;color:#1e3a8a;">${fmtMoney(sell)}</td>
      </tr>`
    })
    .join('')

  const summary = getStoragePricingSummaryLines(sp, { grandTotal })
  const summaryRows = summary.rows
    .map(
      (row) =>
        `<tr class="q-sub-row"${row.taxStyle ? ' style="color:#b45309;"' : ''}><td>${row.label}</td><td style="text-align:right">${fmtMoney(row.amount)}</td></tr>`
    )
    .join('')
  const co = companyOf(payload)

  return `<div class="quote-output" id="quote-printable">
    <div class="q-logo-bar">
      <div>${getLogoHtml(co)}<div class="q-logo-sub">${companySubline(co)}</div></div>
      <div class="q-header-right"><div class="q-co-name">ESTIMATE</div><div class="q-co-detail">Date: ${ctx.today}<br>Expiration: ${ctx.exp}<br>Business/Tax #: ${co.taxId}</div></div>
    </div>
    <div class="q-doc-info">
      <div class="q-field"><label>Prepared For</label><p>${custFull}</p></div>
      <div class="q-field"><label>Location</label><p>${ctx.loc}</p></div>
      <div class="q-field"><label>Project</label><p>${buildings.length} self-storage building${buildings.length !== 1 ? 's' : ''} · ${Number(sf).toLocaleString()} total SF</p></div>
      <div class="q-field"><label>Scope</label><p>Supply, Delivery & Erection</p></div>
    </div>
    <div class="q-price-box">
      <div class="q-price-label">Total Project Investment</div>
      <div class="q-price-val">${fmtMoney(grandTotal)}</div>
      <div class="q-price-sf">${[...priceSfLine(grandSF, sf), 'See Statement of Work for full scope'].join(' · ')}</div>
    </div>
    <div class="q-section" style="margin-top:16px;">
      <div class="q-section-title">Building Breakdown</div>
      <table style="width:100%;border-collapse:collapse;font-size:12px;">
        <thead><tr style="background:#f8f9fb;"><th style="padding:6px 8px;text-align:left;">Building</th><th style="padding:6px 8px;text-align:center;">Dimensions</th><th style="padding:6px 8px;text-align:center;">Slope</th><th style="padding:6px 8px;text-align:center;">SF</th><th style="padding:6px 8px;text-align:center;">Roof Type</th><th style="padding:6px 8px;text-align:right;">Price (Sell)</th></tr></thead>
        <tbody>${bldRows}</tbody>
        <tfoot><tr style="font-weight:700;border-top:2px solid #1e3a8a;"><td colspan="5" style="padding:8px;">Building Subtotal (Sell)</td><td style="padding:8px;text-align:right;color:#1e3a8a;">${fmtMoney(sp.buildingSell)}</td></tr></tfoot>
      </table>
    </div>
    <div class="q-two-col" style="margin-top:16px;">
      <div class="q-section">
        <div class="q-section-title">Pricing Summary (Sell values)</div>
        <div class="q-breakdown"><table>
          ${summaryRows}
          <tr class="q-total-row"><td>Total</td><td style="text-align:right">${fmtMoney(grandTotal)}</td></tr>
        </table></div>
        <p style="font-size:11px;color:#64748b;margin-top:8px;">${
          sp.salesTax?.rate
            ? `Sales tax of ${sp.salesTax.rate}% applied to materials, doors & insulation. Labor/erection not taxed.`
            : 'Sales tax not included — add rate if applicable. Labor/erection is not taxable.'
        } Freight ${sp.shipping ? 'is itemized above' : 'is included in building pricing'}.</p>
      </div>
      <div class="q-section">
        <div class="q-section-title">Scope Included</div>
        <ul class="q-list">
          <li>All ${buildings.length} self-storage metal building system${buildings.length !== 1 ? 's' : ''}</li>
          <li>Primary &amp; secondary structural framing per engineered drawings</li>
          <li>26 GA R-Loc wall panels per specifications</li>
          <li>Delivery &amp; unloading of materials at site</li>
          <li>Full erection of metal building system</li>
        </ul>
      </div>
    </div>
    ${renderMilestoneScheduleSection(ctx)}
    <div class="q-sign">
      <div class="q-sign-block"><strong>${co.name}</strong><div class="q-sign-line"></div><p>Authorized Signature &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; Date</p></div>
      <div class="q-sign-block"><strong>${ctx.cust}</strong><div class="q-sign-line"></div><p>Authorized Signature &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; Date</p></div>
    </div>
    ${ctx.additionalInfo ? `<div style="margin-top:14px;padding:12px;background:#fffbeb;border:1px solid #fcd34d;border-radius:6px;"><div style="font-size:10px;font-weight:700;color:#92400e;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px;">Additional Information</div><p style="font-size:12px;color:#374151;line-height:1.7;white-space:pre-wrap;">${ctx.additionalInfo}</p></div>` : ''}
    <p style="font-size:10px;color:#94a3b8;margin-top:12px;text-align:center;">Thanks for your Business!!! Reach out with any questions · ${co.phone} · ${co.email}</p>
  </div>`
}

// "$24.97/SF · 4,500 SF" — omits the parts we don't have instead of printing "$undefined/SF · 0 SF".
const priceSfLine = (grandSF, sf) => {
  const parts = []
  if (grandSF != null && grandSF !== '' && Number.isFinite(Number(grandSF))) parts.push(`$${grandSF}/SF`)
  if (Number(sf) > 0) parts.push(`${Number(sf).toLocaleString()} SF`)
  return parts
}

const weightLine = (res = {}) => {
  const wt = Number(res.totWt)
  if (!(wt > 0)) return '—'
  const trucks = Number(res.trucks) || 0
  return `${Math.round(wt).toLocaleString()} lbs${trucks > 0 ? ` · ${trucks} truck${trucks !== 1 ? 's' : ''}` : ''}`
}

const generateQuoteHtml = (payload = {}) => {
  if (isStoragePayload(payload)) return generateStorageQuoteHtml(payload)

  const ctx = buildQuoteContext(payload)
  const { res, concrete, insulation, salesTax, grandTotal, grandSF, sf } = ctx
  const concInclude = concrete.include !== false && Number(concrete.appliedSell) > 0
  const insulInclude = insulation.include !== false && Number(insulation.appliedSell) > 0
  const scope = scopeDesc(res.scope)
  const co = companyOf(payload)
  const custFull = ctx.addr
    ? `${ctx.cust}<br><span style="font-weight:400;font-size:11px;color:#64748b;">${ctx.addr}<br>${ctx.loc}</span>`
    : ctx.cust

  return `<div class="quote-output" id="quote-printable">
    <div class="q-logo-bar">
      <div>
        ${getLogoHtml(co)}
        <div class="q-logo-sub">${companySubline(co)}</div>
      </div>
      <div class="q-header-right">
        <div class="q-co-name">ESTIMATE</div>
        <div class="q-co-detail">Date: ${ctx.today}<br>Expiration: ${ctx.exp}<br>Business/Tax #: ${co.taxId}</div>
      </div>
    </div>
    <div class="q-doc-info">
      <div class="q-field"><label>Prepared For</label><p>${custFull}</p></div>
      <div class="q-field"><label>Location</label><p>${ctx.loc}</p></div>
      <div class="q-field"><label>Building</label><p>${ctx.size} ${res.jobType || 'PEMB'}</p></div>
      <div class="q-field"><label>Scope</label><p>${scope}${concInclude ? ' + Concrete' : ''}${insulInclude ? ' + Insulation' : ''}</p></div>
      <div class="q-field"><label>Roof System</label><p>${res.isSS ? 'Standing Seam Metal Roof' : '26 GA Galvalume (R-Panel, screw-down)'}</p></div>
      <div class="q-field"><label>Finish Type</label><p>${ctx.finishShort || finishShortLabel(res.steelFinish, {})}</p></div>
      <div class="q-field"><label>Total Weight</label><p>${weightLine(res)}</p></div>
    </div>
    <div class="q-price-box">
      <div class="q-price-label">Total Project Investment</div>
      <div class="q-price-val">${fmtMoney(grandTotal)}</div>
      <div class="q-price-sf">${[...priceSfLine(grandSF, sf), 'Freight included', ...(concInclude ? ['Concrete included'] : []), ...(insulInclude ? ['Insulation included'] : []), ...((res.pembDrawings || 0) > 0 ? ['Eng. drawings included'] : [])].join(' · ')}</div>
    </div>
    <div class="q-two-col">
      <div class="q-section">
        <div class="q-section-title">Pricing Summary</div>
        <div class="q-breakdown"><table>
          <tr class="q-sub-row"><td>Material (Sell, includes freight)</td><td style="text-align:right">${fmtMoney(res.matSell)}</td></tr>
          ${String(res.scope || '').toLowerCase() !== 'supply' ? `<tr class="q-sub-row"><td>Installation Sell</td><td style="text-align:right">${fmtMoney(res.instSell)}</td></tr>` : ''}
          <tr class="q-sub-row" style="font-weight:600;"><td>Building Subtotal (Sell)</td><td style="text-align:right">${fmtMoney(res.totSell - (res.pembDrawings || 0))}</td></tr>
          ${(Number(res.pembDrawings) || 0) > 0 ? `<tr class="q-sub-row"><td>Engineering Drawings</td><td style="text-align:right">${fmtMoney(res.pembDrawings)}</td></tr>` : ''}
          ${(ctx.pembAddOnTotals?.sell || 0) > 0
            ? `<tr class="q-sub-row"><td>Options &amp; Add-ons</td><td style="text-align:right">${fmtMoney(ctx.pembAddOnTotals.sell)}</td></tr>`
            : (ctx.pembAddOns || [])
                .filter((x) => x.inQuote !== false && (x.sell || x.cost))
                .map(
                  (x) =>
                    `<tr class="q-sub-row"><td>${x.item || 'Add-on'}</td><td style="text-align:right">${fmtMoney(x.sell)}</td></tr>`,
                )
                .join('')}
          ${(ctx.stairSell || 0) > 0
            ? `<tr class="q-sub-row"><td>Staircases (${ctx.staircase.count} × ${fmtMoney(ctx.staircase.unitCost)})</td><td style="text-align:right">${fmtMoney(ctx.stairSell)}</td></tr>`
            : ''}
          ${concInclude ? `<tr class="q-sub-row"><td>Concrete (${concrete.thickness}" · ${concrete.psi} PSI · ${Number(sf).toLocaleString()} SF)</td><td style="text-align:right">${fmtMoney(concrete.appliedSell)}</td></tr>` : ''}
          ${insulInclude ? `<tr class="q-sub-row"><td>Insulation (${insulation.rRoof} roof / ${insulation.rWall} wall · ${Number(sf).toLocaleString()} SF)</td><td style="text-align:right">${fmtMoney(insulation.appliedSell)}</td></tr>` : ''}
          ${salesTax.amount > 0 ? `<tr class="q-sub-row" style="color:#b45309;"><td>Sales Tax (${salesTax.rate}% on materials &amp; insulation — labor not taxed)</td><td style="text-align:right">${fmtMoney(salesTax.amount)}</td></tr>` : ''}
          <tr class="q-total-row"><td>Total</td><td style="text-align:right">${fmtMoney(grandTotal)}</td></tr>
        </table></div>
      </div>
      <div class="q-section">
        <div class="q-section-title">Scope Included</div>
        <ul class="q-list">
          <li>Full ${res.jobType || 'PEMB'} structural system</li>
          <li>${res.isSS ? 'Standing seam roof system' : 'Screw-down metal roof panels'}</li>
          <li>Wall panels, trim &amp; accessories</li>
          <li>All fasteners, sealants &amp; closures</li>
          <li>Freight to jobsite</li>
          ${String(res.scope || '').toLowerCase() !== 'supply' ? '<li>Labor &amp; installation</li><li>Equipment &amp; supervision</li>' : ''}
          ${concInclude ? `<li>Concrete foundation &amp; ${concrete.thickness}" ${concrete.psi} PSI slab</li>` : ''}
          ${insulInclude ? `<li>Insulation — ${insulation.rRoof} roof / ${insulation.rWall} walls</li>` : ''}
          ${(ctx.stairSell || 0) > 0
            ? `<li>${ctx.staircase.count} prefabricated staircase(s) @ ${fmtMoney(ctx.staircase.unitCost)} each</li>`
            : ''}
        </ul>
      </div>
    </div>
    ${renderMilestoneScheduleSection(ctx)}
    <div class="q-sign">
      <div class="q-sign-block"><strong>${co.name}</strong><div class="q-sign-line"></div><p>Authorized Signature &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; Date</p></div>
      <div class="q-sign-block"><strong>${ctx.cust}</strong><div class="q-sign-line"></div><p>Authorized Signature &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; Date</p></div>
    </div>
    ${ctx.additionalInfo ? `<div style="margin-top:14px;padding:12px;background:#fffbeb;border:1px solid #fcd34d;border-radius:6px;"><div style="font-size:10px;font-weight:700;color:#92400e;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px;">Additional Information</div><p style="font-size:12px;color:#374151;line-height:1.7;white-space:pre-wrap;">${ctx.additionalInfo}</p></div>` : ''}
    <p style="font-size:10px;color:#94a3b8;margin-top:12px;text-align:center;">Thanks for your Business! Reach out with any questions · ${co.phone} · ${co.email}</p>
  </div>`
}

const generateSowHtml = (payload = {}) => {
  if (isStoragePayload(payload)) {
    const ctx = buildQuoteContext(payload)
    const co = companyOf(payload)
    const sp = ctx.storagePricing || {}
    const buildings = sp.buildings || ctx.storageData?.buildings || []
    const bldSow = buildings
      .map(
        (b) =>
          `<div style="margin-top:14px;padding:12px 14px;border:1px solid #e2e8f0;border-radius:6px;background:#fafbfc;">
            <div style="font-size:13px;font-weight:700;color:#1e3a8a;margin-bottom:8px;">${b.name || 'Building'} · ${b.width || 0}' × ${b.length || 0}' × ${b.loEave || 0}' eave · ${Number(b.sqft || 0).toLocaleString()} SF</div>
            <ul class="q-list" style="margin:0;"><li>Wall panels: ${b.wallPanel || '26ga R-Loc'}</li><li>Roof panels: ${b.roofPanel || '26ga Galvalume (Screw-Down)'}</li><li>Primary rigid frame structural system per engineered drawings</li></ul>
          </div>`
      )
      .join('')

    return `<div class="quote-output" id="sow-printable">
      <div class="q-logo-bar"><div>${getLogoHtml(co)}<div class="q-logo-sub">${companySubline(co, { short: true })}</div></div>
      <div class="q-header-right"><div class="q-co-name">STATEMENT OF WORK</div><div class="q-co-detail">Date: ${ctx.today}</div></div></div>
      <div class="q-doc-info">
        <div class="q-field"><label>Project Name</label><p>${ctx.cust} Project</p></div>
        <div class="q-field"><label>Customer</label><p>${ctx.cust}</p></div>
        <div class="q-field"><label>Location</label><p>${ctx.loc}</p></div>
        <div class="q-field"><label>Building Size</label><p>${Number(ctx.sf).toLocaleString()} SF Storage</p></div>
      </div>
      <div class="q-section"><div class="q-section-title">Building Scope</div>${bldSow || '<p style="font-size:12px;color:#64748b;">See quote for building details.</p>'}</div>
      <div class="q-price-box" style="margin-top:20px;">
        <div class="q-price-label">Total Project Investment</div>
        <div class="q-price-val">${fmtMoney(ctx.grandTotal)}</div>
        <div class="q-price-sf">${[...priceSfLine(ctx.grandSF, 0), 'Supply, Delivery &amp; Erection'].join(' · ')}</div>
      </div>
    </div>`
  }

  const ctx = buildQuoteContext(payload)
  const co = companyOf(payload)
  const { res, concrete, insulation, grandTotal } = ctx
  const isSupply = String(res.scope || '').toLowerCase() === 'supply'
  const scopeTitle = scopeDesc(res.scope)
  const concInclude = concrete.include !== false && Number(concrete.appliedSell) > 0
  const insulInclude = insulation.include !== false && Number(insulation.appliedSell) > 0

  const concreteSow = concInclude
    ? `<div class="q-section" style="margin-top:16px;">
        <div class="q-section-title">Concrete &amp; Foundation</div>
        <p style="font-size:11px;color:#64748b;margin-bottom:6px;font-weight:600;">${concrete.thickness}" · ${concrete.psi} PSI · $${concrete.sellSF?.toFixed(2) || '0'}/SF · ${Number(res.sf || 0).toLocaleString()} SF · Total: ${fmtMoney(concrete.appliedSell)}</p>
        <ul class="q-list">${(concrete.sowItems || []).map((i) => `<li>${i}</li>`).join('')}${concrete.sowNotes ? `<li>${concrete.sowNotes}</li>` : ''}</ul>
      </div>`
    : ''

  const insulationSow = insulInclude
    ? `<div class="q-section" style="margin-top:16px;">
        <div class="q-section-title">Insulation System</div>
        <p style="font-size:11px;color:#64748b;margin-bottom:6px;font-weight:600;">${insulation.systemLabel} · Roof ${insulation.rRoof} / Wall ${insulation.rWall} · Total: ${fmtMoney(insulation.appliedSell)}</p>
      </div>`
    : ''

  return `<div class="quote-output" id="sow-printable">
    <div class="q-logo-bar">
      <div>${getLogoHtml(co)}<div class="q-logo-sub">${co.tagline} · ${co.address} · ${co.phone}</div></div>
      <div class="q-header-right"><div class="q-co-name">STATEMENT OF WORK</div><div class="q-co-detail">Date: ${ctx.today}</div></div>
    </div>
    <div style="text-align:center;margin-bottom:16px;"><div style="font-size:15px;font-weight:700;color:#111;">${scopeTitle}</div></div>
    <div class="q-doc-info">
      <div class="q-field"><label>Project Name</label><p>${ctx.cust} Project</p></div>
      <div class="q-field"><label>Customer</label><p>${ctx.cust}</p></div>
      <div class="q-field"><label>Location</label><p>${ctx.loc}</p></div>
      <div class="q-field"><label>Building Size</label><p>${ctx.size} ${res.jobType || 'PEMB'}</p></div>
    </div>
    <div class="q-section"><div class="q-section-title">1. Project Overview</div>
      <p style="font-size:12px;color:#374151;line-height:1.7;">${co.name} will furnish${isSupply ? ' and deliver' : ' and install'} a complete Pre-Engineered Metal Building (PEMB) package based on preliminary drawings.</p>
      <ul class="q-list" style="margin-top:8px;">
        <li>Approx. ${ctx.size} eave height</li>
        <li>Clear span rigid frame structure</li>
        <li>Roof system: ${res.isSS ? 'Standing Seam Metal Roof' : '26 GA Galvalume (R-Panel, screw-down)'}</li>
        <li>Wall system: 26 GA panel (color TBD / SMP system)</li>
      </ul>
      <p style="font-size:11px;color:#374151;margin:8px 0 0;font-style:italic;"><strong>Finish:</strong> All secondary framing furnished with <strong id="sow-finish-label">${ctx.finishLabel || finishLabel(res.steelFinish, {})}</strong> finish unless otherwise noted on drawings.</p>
      ${(Number(res.pembDrawings) || 0) > 0 ? `<p style="font-size:11px;color:#374151;margin:6px 0 0;"><strong>Engineering Drawings:</strong> ${fmtMoney(res.pembDrawings)} included in this quote.</p>` : ''}
    </div>
    <div class="q-section"><div class="q-section-title">2. Scope of Work — Inclusions</div>
      <ul class="q-list">
        <li>Rigid frames, purlins, girts, eave struts, bracing (${ctx.finishShort || 'Red Iron'} finish on applicable secondary members)</li>
        <li>Roof &amp; wall panels, trim, fasteners, sealants</li>
        <li>Freight to jobsite</li>
        ${(Number(res.pembDrawings) || 0) > 0 ? '<li>Engineering drawings package</li>' : ''}
        ${!isSupply ? '<li>Full erection crew, lifts, and supervision</li>' : ''}
      </ul>
    </div>
    <div class="q-section"><div class="q-section-title">3. Exclusions (By Others)</div>
      <ul class="q-list q-exc">
        ${!concInclude ? '<li>Concrete foundation, slab, and anchor bolts</li>' : ''}
        ${!insulInclude ? '<li>Insulation system</li>' : ''}
        ${isSupply ? '<li>Building erection / installation</li>' : ''}
        <li>Doors, windows, permits, electrical, plumbing, HVAC</li>
        <li>Sales tax (unless noted)</li>
      </ul>
    </div>
    ${concreteSow}${insulationSow}
    <div class="q-price-box" style="margin-top:20px;">
      <div class="q-price-label">Total Project Investment</div>
      <div class="q-price-val">${fmtMoney(grandTotal)}</div>
      <div class="q-price-sf">${ctx.grandSF != null ? `$${ctx.grandSF}/SF building · ` : ''}${scopeTitle}${concInclude ? ' + Concrete' : ''}</div>
    </div>
    <div class="q-sign">
      <div class="q-sign-block"><strong>${co.name}</strong><div class="q-sign-line"></div><p>Authorized Signature &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; Date</p></div>
      <div class="q-sign-block"><strong>${ctx.cust}</strong><div class="q-sign-line"></div><p>Authorized Signature &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; Date</p></div>
    </div>
  </div>`
}

const formatDepositContractPhrase = (depositTerms) => {
  if (!depositTerms || typeof depositTerms !== 'object') return null
  if (depositTerms.flat != null && Number(depositTerms.flat) > 0) {
    return `$${Math.round(Number(depositTerms.flat)).toLocaleString()}`
  }
  if (depositTerms.pct != null && Number.isFinite(Number(depositTerms.pct))) {
    const pct = Number(depositTerms.pct)
    return `${pct}-percent (${pct}%)`
  }
  return null
}

const generateContractHtml = (payload = {}) => {
  const contract = payload.contract || {}
  const ctx = buildQuoteContext(payload)
  const cust = contract.customer || ctx.cust || '[CUSTOMER LEGAL ENTITY NAME]'
  const addr = contract.address || ctx.addr || ''
  const city = contract.city || ctx.loc || ''
  const email = contract.email || ctx.email || '[E-MAIL ADDRESS]'
  const date = contract.date || ctx.today || '[DATE]'
  const deposit =
    contract.deposit ||
    formatDepositContractPhrase(payload.depositTerms || ctx.depositTerms) ||
    'forty-percent (40%)'
  const type = contract.type || (String(ctx.res.scope || '').toLowerCase() === 'supply' ? 'supply' : 'both')
  const scope = type === 'both' ? 'fabrication, supply, delivery, and installation' : 'fabrication and supply'
  const value = contract.value || fmtMoney(ctx.grandTotal)

  const text = CONTRACT_TEXT
    .replace(/\[DATE\]/g, date)
    .replace(/\[CUSTOMER\]/g, cust)
    .replace(/\[DEPOSIT%\]/g, deposit)
    .replace(
      '[TO BE UPDATED BY STEEL — see attached quote for pricing and specifications]',
      `Total Contract Value: ${value}\nScope: ${scope.charAt(0).toUpperCase() + scope.slice(1)} of pre-engineered metal building materials and systems.`
    )

  const body = text
    .split('\n')
    .map((line) => {
      if (!line.trim()) return '<br>'
      if (/^[A-Z][A-Z\s&]+\.$/.test(line.trim()) || /^[A-Z][A-Z\s]+$/.test(line.trim())) {
        return `<p style="font-weight:700;margin:12px 0 4px;">${line}</p>`
      }
      return `<p style="margin:4px 0;">${line}</p>`
    })
    .join('')

  const sigBlock = `<div style="margin-top:32px;display:grid;grid-template-columns:1fr 1fr;gap:32px;">
    <div><div style="font-weight:700;margin-bottom:20px;">STEEL INVESTMENTS, LLC</div>
    <div style="border-bottom:1px solid #333;margin-bottom:4px;height:24px;"></div><div style="font-size:10px;">Authorized Signature &nbsp;&nbsp; Date</div>
    <div style="margin-top:12px;">Name: Travis Overhue</div><div>Title: Owner</div></div>
    <div><div style="font-weight:700;margin-bottom:20px;">${cust}</div>
    <div style="border-bottom:1px solid #333;margin-bottom:4px;height:24px;"></div><div style="font-size:10px;">Authorized Signature &nbsp;&nbsp; Date</div>
    ${addr ? `<div style="margin-top:12px;">${addr}</div>` : ''}
    ${city ? `<div>${city}</div>` : ''}
    ${email ? `<div>${email}</div>` : ''}</div></div>`

  return `<div class="quote-output" style="font-family:Georgia,serif;font-size:11px;line-height:1.8;color:#111;">
    <div style="text-align:center;font-size:16px;font-weight:700;margin-bottom:16px;border-bottom:2px solid #1e3a8a;padding-bottom:12px;">Fabrication &amp; Supply Agreement</div>
    ${body}${sigBlock}
  </div>`
}

const generateDrawingsHtml = (drawings = [], payload = {}) => {
  const included = (drawings || []).filter((d) => d.includeInQuote !== false && d.fileBase64)
  if (!included.length) return ''
  const co = companyOf(payload)

  return `<div class="quote-output" style="margin-bottom:32px;">
    <div class="q-logo-bar"><div>${getLogoHtml(co)}<div class="q-logo-sub">${co.address} · ${co.phone}</div></div></div>
    <div style="font-size:16px;font-weight:700;text-align:center;margin:16px 0;color:#1e3a8a;">Building Drawings &amp; Plans</div>
    ${included
      .map(
        (img, i) =>
          `<div class="drawing-page" style="${i === 0 ? 'page-break-before:avoid;' : ''}">
            <img src="${img.fileBase64.startsWith('data:') ? img.fileBase64 : `data:image/png;base64,${img.fileBase64}`}" alt="${img.name || 'Drawing'}">
            <div style="font-size:11px;color:#64748b;margin-top:8px;text-align:center;font-weight:600;">${img.name || 'Drawing'}</div>
          </div>`
      )
      .join('')}
  </div>`
}

const generateAssembledHtml = (payload = {}) => {
  const sections = payload.sections || ['quote', 'sow', 'contract', 'drawings']
  const parts = []

  if (sections.includes('quote')) parts.push(`<div class="page-break">${generateQuoteHtml(payload)}</div>`)
  if (sections.includes('sow')) parts.push(`<div class="page-break">${generateSowHtml(payload)}</div>`)
  if (sections.includes('contract')) parts.push(`<div class="page-break">${generateContractHtml(payload)}</div>`)
  if (sections.includes('drawings')) {
    const drawingsHtml = generateDrawingsHtml(
      payload.drawingAttachments || payload.drawings,
      payload,
    )
    if (drawingsHtml) parts.push(drawingsHtml)
  }

  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>${QUOTE_STYLES}</style></head><body>${parts.join('')}</body></html>`
}

const { launchBrowser } = require('../../utils/puppeteerLaunch')

const generateQuotePdf = async (payload = {}) => {
  const html = generateAssembledHtml(payload)
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 60000 })
    const pdfBuffer = await page.pdf({
      format: 'Letter',
      printBackground: true,
      margin: { top: '24px', right: '24px', bottom: '24px', left: '24px' },
    })
    return Buffer.from(pdfBuffer)
  } finally {
    await browser.close()
  }
}

module.exports = {
  QUOTE_STYLES,
  generateQuoteHtml,
  generateSowHtml,
  generateContractHtml,
  generateDrawingsHtml,
  generateStorageQuoteHtml,
  generateAssembledHtml,
  generateQuotePdf,
  getLogoHtml,
}
