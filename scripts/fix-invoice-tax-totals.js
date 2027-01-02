/**
 * Repair invoices whose stored total excludes the tax shown on them
 * (e.g. INV-0056: subtotal 108,000 + tax 7,830, totalAmount 108,000).
 *
 *   node scripts/fix-invoice-tax-totals.js            # dry run — prints what would change
 *   node scripts/fix-invoice-tax-totals.js --apply --db=development    # writes changes
 *
 * Paid invoices are reported but not changed (money already moved against that total).
 * To also correct paid ones after checking what the customer actually paid:
 *   node scripts/fix-invoice-tax-totals.js --apply --db=<name> --include-paid
 */
require('dotenv').config()
const mongoose = require('mongoose')
const { connectWithGuard } = require('./_dbGuard')
const Invoice = require('../src/models/Invoice')

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100

;(async () => {
  const { apply: APPLY } = await connectWithGuard()
  const INCLUDE_PAID = process.argv.includes('--include-paid')
  const invoices = await Invoice.find({ tax: { $gt: 0 } })
    .select('invoiceNumber subtotal markupTotal discount tax totalAmount status')
    .lean()

  let changed = 0
  let skippedPaid = 0
  for (const inv of invoices) {
    const pretax = round2((inv.subtotal || 0) + (inv.markupTotal || 0) - (inv.discount || 0))
    const expected = round2(pretax + inv.tax)
    const total = round2(inv.totalAmount)
    // Only the "total == pretax" case is the bug; anything else may be a deliberate figure.
    if (Math.abs(total - pretax) >= 0.51 || Math.abs(total - expected) < 0.01) continue
    if (inv.status === 'paid' && !INCLUDE_PAID) {
      skippedPaid += 1
      console.log(`SKIP (paid) ${inv.invoiceNumber}: total ${total} → would be ${expected}`)
      continue
    }
    changed += 1
    console.log(`${APPLY ? 'FIX ' : 'WOULD FIX'} ${inv.invoiceNumber} [${inv.status}]: total ${total} → ${expected} (tax ${inv.tax})`)
    if (APPLY) await Invoice.updateOne({ _id: inv._id }, { $set: { totalAmount: expected } })
  }
  console.log(`\n${changed} invoice(s) ${APPLY ? 'fixed' : 'to fix'}; ${skippedPaid} paid invoice(s) left for manual review${skippedPaid ? ' (add --include-paid to fix them too)' : ''}.`)
  if (!APPLY && changed) console.log('Re-run with --apply to write the changes.')
  await mongoose.disconnect()
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
