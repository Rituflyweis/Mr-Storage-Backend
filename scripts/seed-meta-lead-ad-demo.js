#!/usr/bin/env node
/**
 * Seed one Meta Lead Ads demo lead (for admin/sales FE QA).
 * Usage:
 *   node scripts/seed-meta-lead-ad-demo.js
 *   MONGO_DB=development node scripts/seed-meta-lead-ad-demo.js
 */
require('dotenv').config()
const mongoose = require('mongoose')
const Customer = require('../src/models/Customer')
const Lead = require('../src/models/Lead')
const Message = require('../src/models/Message')
const MetaLeadAdSubmission = require('../src/models/MetaLeadAdSubmission')
const User = require('../src/models/User')
const generateCustomerId = require('../src/utils/generateCustomerId')

const formatLeadAdMessage = (fields) => {
  const lines = ['Submitted a Meta (Facebook / Instagram) lead ad form:', '']
  for (const row of fields) {
    const label = String(row.name || '').replace(/_/g, ' ')
    const value = (row.values || []).join(', ')
    if (value) lines.push(`${label}: ${value}`)
  }
  return lines.join('\n').trim()
}

const buildUri = () => {
  const base = process.env.MONGO_URI
  if (!base) throw new Error('MONGO_URI missing')
  const dbName = process.env.MONGO_DB || 'development'
  return base.replace(/\/([^/?]+)(\?|$)/, `/${dbName}$2`)
}

const fieldData = [
  { name: 'full_name', values: ['Jane Smith'] },
  { name: 'email', values: ['jane.smith.meta.demo@example.com'] },
  { name: 'phone_number', values: ['+13125551234'] },
  { name: 'city', values: ['Omaha'] },
  { name: 'state', values: ['NE'] },
  { name: 'zip_code', values: ['68106'] },
  { name: 'what_size_building_do_you_need', values: ['40x60 workshop'] },
  { name: 'timeline', values: ['3-6 months'] },
]

const run = async () => {
  const uri = buildUri()
  await mongoose.connect(uri)
  const dbName = mongoose.connection.name
  console.log('[seed-meta-lead-ad-demo] database:', dbName)

  const sales = await User.findOne({ role: 'sales', isActive: { $ne: false } })
    .select('_id name')
    .lean()
  if (!sales) throw new Error('No active sales user found')

  const stamp = Date.now()
  const leadgenId = `demo-fe-meta-lead-${stamp}`
  const customerId = await generateCustomerId()

  const customer = await Customer.create({
    customerId,
    firstName: 'Jane',
    lastName: 'Smith',
    email: 'jane.smith.meta.demo@example.com',
    phone: { number: '3125551234', countryCode: '+1' },
    source: 'meta_lead_ads',
  })

  const now = new Date()
  const lead = await Lead.create({
    customerId: customer._id,
    source: 'meta_lead_ads',
    lifecycleStatus: 'initial_contact',
    lifecycleHistory: [{ stage: 'initial_contact', changedAt: now, changedBy: null }],
    projectName: '40x60 workshop',
    location: 'Omaha, NE, 68106',
    city: 'Omaha',
    state: 'NE',
    pincode: '68106',
    notes: 'Meta lead ad demo — FE handoff sample',
    assignedSales: sales._id,
    assigningHistory: [
      {
        employeeId: sales._id,
        assignedAt: now,
        method: 'manual',
        assignedBy: null,
      },
    ],
    leadScoring: {
      score: 0,
      temperature: 'cold',
      requirements: '',
      scoreBreakdown: {},
    },
  })

  await MetaLeadAdSubmission.create({
    leadgenId,
    formId: '123456789',
    adId: '52569378110779',
    adgroupId: '987654',
    pageId: process.env.FACEBOOK_PAGE_ID || '894052360447700',
    leadId: lead._id,
    customerId: customer._id,
    fieldData,
    metaCreatedTime: now,
  })

  const content = formatLeadAdMessage(fieldData)
  await Message.create({
    leadId: lead._id,
    customerId: customer._id,
    senderType: 'customer',
    content,
    origin: 'meta_lead',
    senderName: 'Jane Smith',
    isRead: false,
  })

  console.log('[seed-meta-lead-ad-demo] created')
  console.log(
    JSON.stringify(
      {
        database: dbName,
        leadId: String(lead._id),
        jobId: lead.jobId,
        customerId: customer.customerId,
        assignedSales: sales.name,
        assignedSalesId: String(sales._id),
        source: lead.source,
        metaLeadAd: { leadgenId, fieldCount: fieldData.length },
      },
      null,
      2,
    ),
  )
  await mongoose.disconnect()
}

run().catch(async (err) => {
  console.error(err)
  try {
    await mongoose.disconnect()
  } catch {
    /* ignore */
  }
  process.exit(1)
})