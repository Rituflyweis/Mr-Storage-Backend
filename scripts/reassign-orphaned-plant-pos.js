/**
 * Reassign PO orders whose plant assignee no longer exists (or is inactive / not a plant user).
 * Those projects are invisible to every plant user: dashboard 00, Projects 0, delivery cards 0.
 *
 *   node scripts/reassign-orphaned-plant-pos.js                         # dry run: lists orphaned POs + plant users
 *   node scripts/reassign-orphaned-plant-pos.js --to=plant@company.com  # dry run for that target
 *   node scripts/reassign-orphaned-plant-pos.js --to=plant@company.com --apply --db=development
 */
require('dotenv').config()
const mongoose = require('mongoose')
const { connectWithGuard } = require('./_dbGuard')
const POOrder = require('../src/models/POOrder')
const User = require('../src/models/User')

const { arg } = require('./_dbGuard')
const TO = arg('to')

;(async () => {
  const { apply: APPLY } = await connectWithGuard()
  const plantUsers = await User.find({ role: 'plant' }).select('_id name email isActive').lean()
  const validIds = new Set(plantUsers.filter((u) => u.isActive).map((u) => String(u._id)))

  const pos = await POOrder.find({}).select('_id poNumber assignedTo status leadId').lean()
  const orphaned = pos.filter((p) => !p.assignedTo || !validIds.has(String(p.assignedTo)))

  console.log(`Plant users: ${plantUsers.map((u) => `${u.email}${u.isActive ? '' : ' (inactive)'}`).join(', ') || 'none'}`)
  console.log(`${orphaned.length} of ${pos.length} PO order(s) have no active plant assignee.`)
  const byOld = orphaned.reduce((m, p) => m.set(String(p.assignedTo), (m.get(String(p.assignedTo)) || 0) + 1), new Map())
  for (const [id, n] of byOld) console.log(`  assignedTo ${id === 'null' ? '(none)' : id}: ${n}`)

  if (!TO) {
    console.log('\nPass --to=<plant user email> to choose who receives them.')
    return mongoose.disconnect()
  }
  const wanted = String(TO).trim().toLowerCase()
  const target = plantUsers.find((u) => String(u.email || '').trim().toLowerCase() === wanted)
  if (!target || !target.isActive) throw new Error(`No active plant user with email ${TO}`)

  console.log(`\n${APPLY ? 'Reassigning' : 'Would reassign'} ${orphaned.length} PO order(s) to ${target.name} <${target.email}>`)
  if (APPLY && orphaned.length) {
    const r = await POOrder.updateMany({ _id: { $in: orphaned.map((p) => p._id) } }, { $set: { assignedTo: target._id } })
    console.log(`Updated ${r.modifiedCount}.`)
  } else if (orphaned.length) {
    console.log('Re-run with --apply to write the change.')
  }
  await mongoose.disconnect()
})().catch((err) => {
  console.error(err.message || err)
  process.exit(1)
})
