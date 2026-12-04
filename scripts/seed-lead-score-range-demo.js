#!/usr/bin/env node
/**
 * Spread leadScoring.score across 0_30, 30_50, 50_80, 80_100 buckets on dev2 for filter QA.
 *
 *   node scripts/seed-lead-score-range-demo.js
 *   MONGO_DB=dev2 node scripts/seed-lead-score-range-demo.js
 */
require('dotenv').config()
const mongoose = require('mongoose')
const Lead = require('../src/models/Lead')
const { resolveLeadTemperatureFromScore } = require('../src/config/constants')
const { buildActiveLeadMatch } = require('../src/utils/activeLeadScope')

const BUCKET_SCORES = [
  { bucket: '0_30', scores: [8, 18, 28] },
  { bucket: '30_50', scores: [32, 41, 49] },
  { bucket: '50_80', scores: [53, 62, 76] },
  { bucket: '80_100', scores: [82, 91, 98] },
]

const buildUri = () => {
  const base = process.env.MONGO_URI
  if (!base) throw new Error('MONGO_URI missing')
  const dbName = process.env.MONGO_DB || ''
  if (!dbName) return base
  return base.replace(/\/([^/?]+)(\?|$)/, `/${dbName}$2`)
}

const run = async () => {
  const uri = buildUri()
  await mongoose.connect(uri)
  const dbName = mongoose.connection.name
  if (dbName === 'development' || dbName === 'staging') {
    throw new Error(
      `Refusing to seed "${dbName}". Set MONGO_DB=dev2 — not development/staging.`,
    )
  }
  console.log('[seed-lead-score-range] database:', dbName)

  const needed = BUCKET_SCORES.reduce((n, b) => n + b.scores.length, 0)
  const base = {
    ...buildActiveLeadMatch(),
    'leadScoring.temperatureManual': { $ne: true },
  }

  const candidates = await Lead.find(base)
    .select('_id projectName jobId leadScoring.score')
    .sort({ createdAt: -1 })
    .limit(needed)
    .lean()

  if (candidates.length < needed) {
    throw new Error(
      `Need ${needed} active leads without manual temperature; found ${candidates.length}.`,
    )
  }

  const now = new Date()
  let i = 0
  const updates = []

  for (const { bucket, scores } of BUCKET_SCORES) {
    for (const score of scores) {
      const lead = candidates[i]
      i += 1
      const temperature = resolveLeadTemperatureFromScore(score)
      await Lead.updateOne(
        { _id: lead._id },
        {
          $set: {
            'leadScoring.score': score,
            'leadScoring.temperature': temperature,
            'leadScoring.lastScoredAt': now,
          },
        },
      )
      updates.push({
        bucket,
        score,
        temperature,
        leadId: String(lead._id),
        jobId: lead.jobId,
        projectName: lead.projectName,
      })
    }
  }

  console.log('[seed-lead-score-range] updated', updates.length, 'leads:')
  for (const row of updates) {
    console.log(
      `  ${row.bucket} score=${row.score} (${row.temperature}) ${row.jobId || row.leadId} ${row.projectName || ''}`,
    )
  }

  const match = buildActiveLeadMatch()
  for (const [min, max, label] of [
    [0, 30, '0_30'],
    [30, 50, '30_50'],
    [50, 80, '50_80'],
    [80, 100, '80_100'],
  ]) {
    const count = await Lead.countDocuments({
      ...match,
      'leadScoring.score': { $gte: min, $lte: max },
    })
    console.log(`[verify] ${label}: ${count} active leads`)
  }

  await mongoose.disconnect()
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})