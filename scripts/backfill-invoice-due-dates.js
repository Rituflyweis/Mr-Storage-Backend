/**
 * Give customer invoices with no payment terms the default 15 days and a due date,
 * so they sort with the others in Accounts → Invoices.
 * Paid invoices get a due date too (it only affects sorting and ageing, not money).
 *
 *   node scripts/backfill-invoice-due-dates.js                      # dry run, changes nothing
 *   node scripts/backfill-invoice-due-dates.js --apply --db=dev2     # write
 */
require('dotenv').config()
const { connectWithGuard } = require('./_dbGuard')
const Invoice = require('../src/models/Invoice')
const { computeInvoiceDueDate } = require('../src/utils/invoiceDueDate')

const DEFAULT_DAYS = 15

;(async () => {
  const { apply: APPLY } = await connectWithGuard()
  const rows = await Invoice.find({
    invoiceType: { $in: ['customer', null] },
    $or: [{ dueDate: null }, { daysToPay: null }],
  })
    .select('_id invoiceNumber date daysToPay dueDate status createdAt')
    .lean()
  let changed = 0
  for (const inv of rows) {
    const days = inv.daysToPay == null ? DEFAULT_DAYS : Number(inv.daysToPay)
    const due = computeInvoiceDueDate(inv.date || inv.createdAt, days)
    console.log(`${APPLY ? 'FIX' : 'WOULD FIX'} ${inv.invoiceNumber} [${inv.status}]: daysToPay ${inv.daysToPay ?? '—'} → ${days}, due ${due ? due.toISOString().slice(0, 10) : '—'}`)
    if (APPLY) {
      // updateOne: only these two fields change; totals and status are untouched.
      await Invoice.updateOne({ _id: inv._id }, { $set: { daysToPay: days, dueDate: due } })
    }
    changed++
  }
  console.log(`\n${changed} invoice(s) ${APPLY ? 'updated' : 'to update'}.${APPLY ? '' : ' Re-run with --apply --db=<name> to write.'}`)
  process.exit(0)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
