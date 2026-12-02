#!/usr/bin/env node
/**
 * Seed Messenger chat messages with attachments + links for admin/sales FE QA.
 *
 * Usage (uses dev2 from .env path by default — NOT development/staging):
 *   node scripts/seed-messenger-chat-attachments-demo.js
 *   MONGO_DB=dev2 node scripts/seed-messenger-chat-attachments-demo.js
 */
require('dotenv').config()
const mongoose = require('mongoose')
const Customer = require('../src/models/Customer')
const Lead = require('../src/models/Lead')
const Message = require('../src/models/Message')
const generateCustomerId = require('../src/utils/generateCustomerId')
const { enrichMessageForClient } = require('../src/utils/messageContent.util')

const DEMO_PROJECT_NAME = 'FE Messenger — attachments & links demo'
const DEMO_PSID = 'fe-demo-messenger-attachments'
const TAG = `fe-messenger-attach-${Date.now()}`

const buildUri = () => {
  const base = process.env.MONGO_URI
  if (!base) throw new Error('MONGO_URI missing')
  const dbName = process.env.MONGO_DB || ''
  if (!dbName) return base
  return base.replace(/\/([^/?]+)(\?|$)/, `/${dbName}$2`)
}

const SAMPLE_IMAGE_URL = 'https://picsum.photos/seed/mrstorage-demo/640/480.jpg'
const SAMPLE_FILE_URL = 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf'

const run = async () => {
  const uri = buildUri()
  await mongoose.connect(uri)
  const dbName = mongoose.connection.name
  if (dbName === 'development' || dbName === 'staging') {
    throw new Error(
      `Refusing to seed "${dbName}". Set MONGO_DB=dev2 (or your dev DB) — not development/staging.`,
    )
  }
  console.log('[seed-messenger-attach] database:', dbName)

  let customer = await Customer.findOne({ facebookPsid: DEMO_PSID }).lean()
  if (!customer) {
    const customerId = await generateCustomerId()
    customer = await Customer.create({
      customerId,
      firstName: 'FE',
      lastName: 'AttachmentsDemo',
      email: `fe.attachments.demo+${TAG}@example.com`,
      facebookPsid: DEMO_PSID,
      source: 'messenger',
    })
    console.log('[seed] created customer:', customer._id, customer.email)
  } else {
    customer = await Customer.findById(customer._id)
  }

  let lead = await Lead.findOne({
    customerId: customer._id,
    source: 'messenger',
    projectName: DEMO_PROJECT_NAME,
  }).lean()

  if (!lead) {
    lead = await Lead.create({
      customerId: customer._id,
      source: 'messenger',
      lifecycleStatus: 'initial_contact',
      lifecycleHistory: [{ stage: 'initial_contact', changedAt: new Date(), changedBy: null }],
      projectName: DEMO_PROJECT_NAME,
      location: 'Demo, NE 68106',
      notes: 'FE QA — Messenger attachments & clickable links (safe to delete)',
    })
    console.log('[seed] created lead:', lead._id, 'jobId:', lead.jobId)
  } else {
    console.log('[seed] using lead:', lead._id, 'jobId:', lead.jobId)
  }

  const existing = await Message.findOne({
    leadId: lead._id,
    facebookMid: `${TAG}-customer-image`,
  }).lean()
  if (existing) {
    console.log('[seed] already seeded for this run tag; skip inserts.')
    printHandoff(lead, customer)
    await mongoose.disconnect()
    return
  }

  const base = new Date()
  const t = (min) => new Date(base.getTime() + min * 60_000)

  const rows = [
    {
      senderType: 'customer',
      senderName: 'FE AttachmentsDemo',
      content: 'Here is a photo of the slab layout we want.',
      attachments: [
        {
          type: 'image',
          url: SAMPLE_IMAGE_URL,
          title: 'slab-layout.jpg',
          mimeType: 'image/jpeg',
        },
      ],
      facebookMid: `${TAG}-customer-image`,
      createdAt: t(0),
    },
    {
      senderType: 'ai',
      senderName: 'Sam',
      content:
        'Thanks — I can see you shared an image. Sales will view it in chat. What size building are you planning?',
      attachments: [],
      createdAt: t(1),
    },
    {
      senderType: 'customer',
      senderName: 'FE AttachmentsDemo',
      content:
        'Specs here https://steelbuildingdepot.com/buildings and also this PDF from our engineer.',
      attachments: [
        {
          type: 'file',
          url: SAMPLE_FILE_URL,
          title: 'engineer-notes.pdf',
          mimeType: 'application/pdf',
        },
      ],
      links: ['https://steelbuildingdepot.com/buildings'],
      facebookMid: `${TAG}-customer-link-file`,
      createdAt: t(2),
    },
    {
      senderType: 'customer',
      senderName: 'FE AttachmentsDemo',
      content: 'Two images from the job site:',
      attachments: [
        {
          type: 'image',
          url: 'https://picsum.photos/seed/mrstorage-demo-2/640/480.jpg',
          title: 'site-1.jpg',
          mimeType: 'image/jpeg',
        },
        {
          type: 'image',
          url: 'https://picsum.photos/seed/mrstorage-demo-3/640/480.jpg',
          title: 'site-2.jpg',
          mimeType: 'image/jpeg',
        },
      ],
      facebookMid: `${TAG}-customer-multi-image`,
      createdAt: t(3),
    },
  ]

  for (const row of rows) {
    const links = row.links || undefined
    const doc = {
      leadId: lead._id,
      customerId: customer._id,
      origin: 'messenger',
      senderType: row.senderType,
      senderName: row.senderName,
      content: row.content,
      attachments: row.attachments || [],
      ...(row.facebookMid ? { facebookMid: row.facebookMid } : {}),
      createdAt: row.createdAt,
    }
    const msg = await Message.create(doc)
    const apiShape = enrichMessageForClient({
      ...msg.toObject(),
      origin: 'messenger',
      source: 'facebook',
      sourceLabel: 'Facebook',
    })
    console.log('[seed] message', row.senderType, msg._id, 'attachments:', apiShape.attachments.length, 'links:', apiShape.links.length)
  }

  printHandoff(lead, customer)
  await mongoose.disconnect()
}

const printHandoff = (lead, customer) => {
  console.log('\n--- FE handoff ---')
  console.log('Database:', mongoose.connection?.name || '(disconnected)')
  console.log('Lead ID (MongoDB _id):', lead._id)
  console.log('jobId (display after API enrich):', lead.jobId)
  console.log('Project:', DEMO_PROJECT_NAME)
  console.log('Customer:', customer.firstName, customer.lastName)
  console.log('Open chat: GET /api/admin/leads/' + lead._id + '/detail')
  console.log('Transcripts: GET /api/admin/leads/' + lead._id + '/transcripts?channel=messenger')
  console.log('Filter leads list search:', DEMO_PROJECT_NAME)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})