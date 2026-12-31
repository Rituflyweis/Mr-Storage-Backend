// One rule for an invoice's charged tax and total, used by the API response, lists,
// stats, exports and the Invoice pre-save hook, so stored and shown totals never differ.

const num = (value, fallback = 0) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}
const round2 = (n) => Math.round(n * 100) / 100

// Header tax wins; otherwise the sum of line taxes.
const resolveChargedInvoiceTax = (invoice = {}) => {
  const header = num(invoice.tax, 0)
  if (header > 0) return round2(header)
  const lines = Array.isArray(invoice.lineItems) ? invoice.lineItems : []
  return round2(lines.reduce((s, li) => s + num(li?.taxAmount, 0), 0))
}

/**
 * The tax and total an invoice charges. Paid invoices keep the amount that was collected.
 * A total that was typed by hand (not subtotal + markup − discount [+ old tax]) is kept.
 */
const computeChargedInvoiceTotals = (invoice = {}) => {
  const chargedTax = resolveChargedInvoiceTax(invoice)
  const storedTax = num(invoice.tax, 0)
  const currentTotal = num(invoice.totalAmount, 0)
  let totalAmount = invoice.totalAmount
  if (invoice.status !== 'paid' && chargedTax > 0) {
    const pretax = num(invoice.subtotal, 0) + num(invoice.markupTotal, 0) - num(invoice.discount, 0)
    const followsFormula =
      !currentTotal ||
      Math.abs(currentTotal - pretax) < 0.51 ||
      Math.abs(currentTotal - (pretax + storedTax)) < 0.51
    if (followsFormula) totalAmount = round2(pretax + chargedTax)
  }
  return { tax: invoice.status === 'paid' ? invoice.tax : chargedTax, totalAmount }
}

module.exports = { resolveChargedInvoiceTax, computeChargedInvoiceTotals }
