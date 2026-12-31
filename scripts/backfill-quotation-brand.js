/**
 * Give existing quotations a companyBrand from their source estimate / custom quote.
 * Quotations with no source and no brand stay empty (documents keep printing SBD, as today).
 *
 *   node scripts/backfill-quotation-brand.js          # dry run
 *   node scripts/backfill-quotation-brand.js --apply --db=development
 */
require('dotenv').config()
const mongoose = require('mongoose')
const { connectWithGuard } = require('./_dbGuard')
const Quotation = require('../src/models/Quotation')
const EstimateQuote = require('../src/models/EstimateQuote')
const CustomQuote = require('../src/models/CustomQuote')
const { resolveCompanyKey } = require('../src/services/quoting/companyInfo')


;(async () => {
  const { apply: APPLY } = await connectWithGuard()
  const rows = await Quotation.find({ $or: [{ companyBrand: null }, { companyBrand: { $exists: false } }] })
    .select('_id quoteNumber sourceEstimateId sourceCustomQuoteId')
    .lean()
  let set = 0
  for (const q of rows) {
    let brand = null
    if (q.sourceEstimateId) {
      const e = await EstimateQuote.findById(q.sourceEstimateId).select('companyBrand company').lean()
      brand = resolveCompanyKey(e?.companyBrand) || resolveCompanyKey(e?.company)
    } else if (q.sourceCustomQuoteId) {
      const c = await CustomQuote.findById(q.sourceCustomQuoteId).select('company').lean()
      brand = resolveCompanyKey(c?.company)
    }
    console.log(`${q.quoteNumber || q._id}: ${brand || '(no source brand — left empty, prints SBD)'}`)
    if (brand) {
      set += 1
      if (APPLY) await Quotation.updateOne({ _id: q._id }, { $set: { companyBrand: brand } })
    }
  }
  console.log(`\n${set} of ${rows.length} quotation(s) ${APPLY ? 'updated' : 'would be updated'}.`)
  if (!APPLY && set) console.log('Re-run with --apply to write the change.')
  await mongoose.disconnect()
})().catch((e) => { console.error(e); process.exit(1) })
