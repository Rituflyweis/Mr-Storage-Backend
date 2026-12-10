/**
 * End-to-end local test: PM + installer delivery reminders (email, SMS, HTTP, automation).
 *
 * Usage:
 *   node scripts/test-delivery-staff-reminders-local.js
 *   node scripts/test-delivery-staff-reminders-local.js --http-only
 *   node scripts/test-delivery-staff-reminders-local.js --service-only
 *
 * Optional env (defaults reuse PM contacts for installer if installer vars unset):
 *   DELIVERY_STAFF_TEST_PM_EMAIL, DELIVERY_STAFF_TEST_PM_PHONE
 *   DELIVERY_STAFF_TEST_INSTALLER_EMAIL, DELIVERY_STAFF_TEST_INSTALLER_PHONE
 *   BASE_URL (default http://127.0.0.1:5001)
 */
require('dotenv').config()
const http = require('http')
const https = require('https')
const mongoose = require('mongoose')
const connectDB = require('../src/config/db')
const Delivery = require('../src/models/Delivery')
const Lead = require('../src/models/Lead')
const DeliveryStaffContactDirectory = require('../src/models/DeliveryStaffContactDirectory')
const DeliveryStaffReminderLog = require('../src/models/DeliveryStaffReminderLog')
const POOrder = require('../src/models/POOrder')
const generateDeliveryNumber = require('../src/utils/generateDeliveryNumber')
const { isEmailConfigured } = require('../src/services/email/mailer')
const { isTwilioConfigured } = require('../src/services/sms/sms.service')
const {
  sendStaffRemindersForDelivery,
  processDeliveryStaffReminderSweep,
  calendarDateKeyInTz,
  shouldSendReminderToday,
} = require('../src/services/delivery/deliveryStaffReminder.service')

const BASE = (process.env.BASE_URL || 'http://127.0.0.1:5001').replace(/\/$/, '')
const args = new Set(process.argv.slice(2))
const httpOnly = args.has('--http-only')
const serviceOnly = args.has('--service-only')

const testPm = {
  name: 'Local Test PM',
  email: (process.env.DELIVERY_STAFF_TEST_PM_EMAIL || process.env.DELIVERY_STAFF_TEST_EMAIL || '').trim(),
  phone: (process.env.DELIVERY_STAFF_TEST_PM_PHONE || process.env.DELIVERY_STAFF_TEST_PHONE || '').trim(),
}
const testInstaller = {
  name: 'Local Test Installer',
  email: (process.env.DELIVERY_STAFF_TEST_INSTALLER_EMAIL || testPm.email).trim(),
  phone: (process.env.DELIVERY_STAFF_TEST_INSTALLER_PHONE || testPm.phone).trim(),
}

const assert = (c, m) => {
  if (!c) throw new Error(m)
}

const request = (method, path, { token, body } = {}) =>
  new Promise((resolve, reject) => {
    const url = new URL(path, BASE)
    const lib = url.protocol === 'https:' ? https : http
    const payload = body ? JSON.stringify(body) : null
    const req = lib.request(
      url,
      {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let data = ''
        res.on('data', (c) => (data += c))
        res.on('end', () => {
          let json = null
          try {
            json = JSON.parse(data)
          } catch {
            json = { raw: data.slice(0, 400) }
          }
          resolve({ status: res.statusCode, json })
        })
      }
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })

async function loginApiUser() {
  const email =
    process.env.ADMIN_LOGIN_EMAIL
    || process.env.PLANT_LOGIN_EMAIL
    || 'plant@flyweis.test'
  const password =
    process.env.ADMIN_LOGIN_PASSWORD
    || process.env.PLANT_LOGIN_PASSWORD
    || 'Plant@1234'
  const res = await request('POST', '/api/auth/login', { body: { email, password } })
  assert(res.status === 200 && res.json.success, `API login failed: ${res.status} ${res.json.message || ''}`)
  const prefix =
    email.includes('admin') || process.env.ADMIN_LOGIN_EMAIL
      ? '/api/admin/plant'
      : '/api/plant'
  return { token: res.json.data.accessToken, prefix }
}

function addCalendarDays(date, days) {
  const d = new Date(date)
  d.setUTCDate(d.getUTCDate() + days)
  return d
}

async function runServiceTests() {
  console.log('\n=== Service-layer tests ===')
  assert(testPm.email || testPm.phone, 'Set DELIVERY_STAFF_TEST_PM_EMAIL and/or DELIVERY_STAFF_TEST_PM_PHONE in .env')
  console.log('Channels:', { email: isEmailConfigured(), sms: isTwilioConfigured() })
  console.log('PM target:', { email: testPm.email ? '(set)' : '(missing)', phone: testPm.phone ? '(set)' : '(missing)' })
  console.log('Installer target:', {
    email: testInstaller.email ? '(set)' : '(missing)',
    phone: testInstaller.phone ? '(set)' : '(missing)',
  })

  const lead = await Lead.findOne({ isTerminated: { $ne: true } }).select('_id projectName jobId customerId').lean()
  assert(lead, 'No lead in DB — seed data first')

  const deliveryDate = addCalendarDays(new Date(), 3)
  const deliveryNumber = await generateDeliveryNumber()
  const delivery = await Delivery.create({
    leadId: lead._id,
    deliveryNumber,
    status: 'scheduled',
    deliveryLocation: '123 Test Jobsite Rd, Austin, TX',
    loadDescription: 'Bundle A — wall panels (local test)',
    deliveryDate,
    receivingPoc: 'Site POC Test',
    pickupContactPhone: '+15559876543',
    projectManager: testPm,
    installer: testInstaller,
    staffReminder: {
      enabled: true,
      daysBeforeStart: 3,
      dailyUntilDelivery: true,
      channels: { email: true, sms: true },
    },
    statusHistory: [{ status: 'scheduled', changedAt: new Date() }],
  })
  console.log('Created test delivery', delivery._id.toString(), deliveryNumber)

  const todayKey = calendarDateKeyInTz(new Date(), 'America/Chicago')
  const deliveryKey = calendarDateKeyInTz(deliveryDate, 'America/Chicago')
  const shouldToday = shouldSendReminderToday(delivery.toObject(), todayKey, deliveryKey)
  console.log('Automated window:', { todayKey, deliveryKey, shouldSendToday: shouldToday })
  assert(shouldToday, 'Expected automated reminder to run today for D+3 delivery with daysBeforeStart=3')

  const manual = await sendStaffRemindersForDelivery(delivery.toObject(), { manual: true })
  console.log('Manual staff channels:', JSON.stringify(manual, null, 2))
  const manualOk =
    (testPm.email ? manual.projectManager?.email : true)
    && (testPm.phone ? manual.projectManager?.sms : true)
    && (testInstaller.email ? manual.installer?.email : true)
    && (testInstaller.phone ? manual.installer?.sms : true)
  assert(manualOk, 'Manual send did not report success on all configured channels')

  const dirCount = await DeliveryStaffContactDirectory.countDocuments({
    role: { $in: ['project_manager', 'installer'] },
    $or: [{ email: testPm.email }, { email: testInstaller.email }].filter((q) => q.email),
  })
  console.log('Directory contacts matching test emails:', dirCount)

  const sweep1 = await processDeliveryStaffReminderSweep()
  console.log('Automated sweep 1:', sweep1)
  const sweep2 = await processDeliveryStaffReminderSweep()
  console.log('Automated sweep 2 (dedupe):', sweep2)

  const logCount = await DeliveryStaffReminderLog.countDocuments({ deliveryId: delivery._id })
  console.log('Reminder log rows for delivery:', logCount)
  assert(logCount >= 1, 'Expected at least one dispatch log row after automated sweep')

  await Delivery.findByIdAndDelete(delivery._id)
  await DeliveryStaffReminderLog.deleteMany({ deliveryId: delivery._id })
  console.log('Cleaned up test delivery')
}

async function runHttpTests() {
  console.log('\n=== HTTP API tests ===')
  const health = await request('GET', '/health').catch((e) => ({ status: 0, json: { message: e.message } }))
  assert(health.status === 200, `Server not reachable at ${BASE} — run: node server.js`)

  const { token, prefix } = await loginApiUser()
  const po = await POOrder.findOne({ status: 'approved' }).select('leadId').lean()
  assert(po?.leadId, 'No approved PO in DB — cannot test plant delivery create')
  const leadId = po.leadId.toString()

  const deliveryDate = addCalendarDays(new Date(), 2).toISOString()
  const createBody = {
    leadId,
    deliveryDate,
    deliveryLocation: '456 Scheduler Lane',
    loadDescription: 'HTTP test load',
    projectManager: testPm,
    installer: testInstaller,
    staffReminder: { daysBeforeStart: 2, dailyUntilDelivery: true },
  }
  const created = await request('POST', `${prefix}/deliveries`, { token, body: createBody })
  assert(created.status === 201 && created.json.success, `create delivery: ${created.status} ${JSON.stringify(created.json).slice(0, 200)}`)
  const deliveryId = created.json.data.delivery._id
  console.log('HTTP created delivery', deliveryId)

  const detail = await request('GET', `${prefix}/deliveries/${deliveryId}/detail`, { token })
  assert(detail.status === 200, 'detail failed')
  assert(detail.json.data?.delivery?.projectManager?.name === testPm.name, 'detail missing PM')

  const remind = await request('POST', `${prefix}/deliveries/${deliveryId}/send-reminder`, {
    token,
    body: { message: 'Local HTTP reminder test' },
  })
  assert(remind.status === 200 && remind.json.success, `send-reminder: ${remind.status} ${remind.json.message}`)
  console.log('HTTP send-reminder channels:', JSON.stringify(remind.json.data.channels, null, 2))
  assert(remind.json.data.channels?.staff, 'Response missing channels.staff')

  const listContacts = await request('GET', `${prefix}/delivery-staff-contacts?role=installer`, { token })
  assert(listContacts.status === 200 && Array.isArray(listContacts.json.data?.contacts), 'directory list failed')

  await Delivery.findByIdAndDelete(deliveryId)
  console.log('HTTP test delivery cleaned up')
}

async function main() {
  console.log('[delivery-staff-reminders] local E2E')
  if (!httpOnly) {
    await connectDB()
    try {
      await runServiceTests()
    } finally {
      await mongoose.disconnect()
    }
  }
  if (!serviceOnly) {
    await connectDB()
    try {
      await runHttpTests()
    } finally {
      await mongoose.disconnect()
    }
  }
  console.log('\n✅ All local delivery staff reminder tests passed.')
  console.log('Check PM/installer inboxes and phones for real messages when SMTP/Twilio are live.')
}

main().catch((err) => {
  console.error('\n❌', err.message)
  process.exit(1)
})