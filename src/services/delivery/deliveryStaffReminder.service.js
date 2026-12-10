const Delivery = require('../../models/Delivery')
const Lead = require('../../models/Lead')
const ShipperRequest = require('../../models/ShipperRequest')
const FreightBid = require('../../models/FreightBid')
const DeliveryStaffReminderLog = require('../../models/DeliveryStaffReminderLog')
const { sendSms, isTwilioConfigured } = require('../sms/sms.service')
const { sendDeliveryStaffReminderEmail, isEmailConfigured } = require('../email/mailer')
const { contactHasChannel } = require('../../utils/deliveryStaffContact.util')
const { VOICE_OUTBOUND_DEFAULT_TZ } = require('../../config/env')

const REMINDER_TZ = VOICE_OUTBOUND_DEFAULT_TZ || 'America/Chicago'

const INELIGIBLE_STATUSES = new Set(['cancelled', 'delivered', 'draft'])

let runner = null

const formatSmsPhone = (phone) => {
  if (!phone) return ''
  if (typeof phone === 'string') return phone.trim()
  const cc = String(phone.countryCode || '').trim()
  const num = String(phone.number || '').trim()
  if (!num) return ''
  return `${cc}${num}`.replace(/\s+/g, '')
}

const formatDeliveryTimeWindow = (start = '', end = '') => {
  const s = String(start || '').trim()
  const e = String(end || '').trim()
  if (s && e) return `${s} - ${e}`
  return s || e || ''
}

const calendarDateKeyInTz = (date, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const y = parts.find((p) => p.type === 'year')?.value
  const m = parts.find((p) => p.type === 'month')?.value
  const d = parts.find((p) => p.type === 'day')?.value
  return `${y}-${m}-${d}`
}

const dateKeyToUtcMs = (dateKey) => {
  const [y, m, d] = String(dateKey).split('-').map(Number)
  return Date.UTC(y, m - 1, d)
}

const daysBetweenCalendarDates = (fromKey, toKey) =>
  Math.round((dateKeyToUtcMs(toKey) - dateKeyToUtcMs(fromKey)) / (24 * 60 * 60 * 1000))

const shouldSendReminderToday = (delivery, todayKey, deliveryKey) => {
  const settings = delivery.staffReminder || {}
  if (!settings.enabled) return false
  const daysUntil = daysBetweenCalendarDates(todayKey, deliveryKey)
  if (daysUntil < 0) return false
  if (settings.dailyUntilDelivery) {
    const start = Number(settings.daysBeforeStart ?? 3)
    return daysUntil <= start && daysUntil >= 0
  }
  const offsets = Array.isArray(settings.reminderDayOffsets) ? settings.reminderDayOffsets : [3, 2, 1]
  return offsets.includes(daysUntil)
}

const fetchShipperVendorName = async (leadId) => {
  const request = await ShipperRequest.findOne({
    leadId,
    status: { $in: ['approved', 'submitted', 'comparison_completed', 'sent'] },
  })
    .populate('vendorId', 'vendorName')
    .sort({ updatedAt: -1 })
    .lean()
  return request?.vendorId?.vendorName || ''
}

const buildOnsiteContactLabel = (delivery) => {
  const site = delivery.siteContact || {}
  const name = site.contactName || delivery.receivingPoc || ''
  const phone = site.phone || delivery.pickupContactPhone || ''
  const email = site.email || delivery.receivingPocEmail || ''
  const parts = [name, phone, email].filter(Boolean)
  return parts.join(' · ') || '—'
}

const buildReminderContext = async (delivery, lead) => {
  const deliveryDate = delivery.deliveryDate ? new Date(delivery.deliveryDate) : null
  const windowLabel =
    delivery.timings ||
    formatDeliveryTimeWindow(delivery.timeWindowStart, delivery.timeWindowEnd) ||
    delivery.deliveryTime ||
    ''
  const supplier = await fetchShipperVendorName(delivery.leadId)
  let carrierName = ''
  if (delivery.selectedCarrierBidId) {
    const bid = await FreightBid.findById(delivery.selectedCarrierBidId)
      .populate('carrierId', 'carrierName')
      .lean()
    carrierName = bid?.carrierId?.carrierName || ''
  }
  return {
    projectName: lead?.projectName || '',
    jobId: lead?.jobId || '',
    deliveryNumber: delivery.deliveryNumber || '',
    siteAddress:
      delivery.deliveryLocation || delivery.deliveryLocationData?.address || '—',
    deliveryDateLabel: deliveryDate
      ? deliveryDate.toLocaleDateString('en-US', { timeZone: REMINDER_TZ })
      : 'TBD',
    timeWindow: windowLabel || '—',
    supplier: supplier || carrierName || '—',
    loadDescription: delivery.loadDescription || delivery.description || '—',
    unloadingContact: delivery.installer?.name
      ? `${delivery.installer.name}${delivery.installer.phone ? ` (${delivery.installer.phone})` : ''}`
      : '—',
    onsiteContact: buildOnsiteContactLabel(delivery),
  }
}

const buildStaffReminderBody = (ctx, customNote = '') => {
  const lines = [
    customNote || 'Delivery reminder',
    `Project: ${ctx.projectName}`,
    ctx.jobId ? `Job ID: ${ctx.jobId}` : null,
    `Site: ${ctx.siteAddress}`,
    `Delivery: ${ctx.deliveryDateLabel}${ctx.timeWindow !== '—' ? ` (${ctx.timeWindow})` : ''}`,
    `Supplier: ${ctx.supplier}`,
    `On the load: ${ctx.loadDescription}`,
    `Unloading: ${ctx.unloadingContact}`,
    `On-site contact: ${ctx.onsiteContact}`,
  ].filter(Boolean)
  return lines.join('\n')
}

const logDispatch = async (payload) => {
  try {
    await DeliveryStaffReminderLog.create(payload)
    return true
  } catch (err) {
    if (err?.code === 11000) return false
    throw err
  }
}

const sendToRecipient = async ({
  delivery,
  lead,
  role,
  contact,
  ctx,
  settings,
  reminderDateKey,
  customNote,
  skipDedupe,
}) => {
  const channels = { email: false, sms: false }
  if (!contact || (!contact.name && !contact.email && !contact.phone)) return channels

  const body = buildStaffReminderBody(ctx, customNote)
  const subject = `Delivery reminder: ${ctx.projectName || ctx.deliveryNumber || 'Scheduled load'}`

  if (settings.channels?.email !== false && contactHasChannel(contact, 'email') && isEmailConfigured()) {
    const canSend = skipDedupe
      || (await logDispatch({
        deliveryId: delivery._id,
        recipientRole: role,
        channel: 'email',
        reminderDateKey,
        status: 'sent',
      }))
    if (canSend) {
      try {
        await sendDeliveryStaffReminderEmail({
          toEmail: contact.email,
          recipientName: contact.name,
          subject,
          bodyText: body,
          ctx,
        })
        channels.email = true
      } catch (err) {
        await DeliveryStaffReminderLog.updateOne(
          { deliveryId: delivery._id, recipientRole: role, channel: 'email', reminderDateKey },
          { $set: { status: 'failed', error: err.message } }
        ).catch(() => {})
        console.error('[deliveryStaffReminder] email failed:', err.message)
      }
    }
  }

  if (settings.channels?.sms !== false && contactHasChannel(contact, 'sms') && isTwilioConfigured()) {
    const to = formatSmsPhone(contact.phone)
    if (to) {
      const canSend = skipDedupe
        || (await logDispatch({
          deliveryId: delivery._id,
          recipientRole: role,
          channel: 'sms',
          reminderDateKey,
          status: 'sent',
        }))
      if (canSend) {
        try {
          await sendSms({ to, body })
          channels.sms = true
        } catch (err) {
          await DeliveryStaffReminderLog.updateOne(
            { deliveryId: delivery._id, recipientRole: role, channel: 'sms', reminderDateKey },
            { $set: { status: 'failed', error: err.message } }
          ).catch(() => {})
          console.error('[deliveryStaffReminder] sms failed:', err.message)
        }
      }
    }
  }

  return channels
}

const sendStaffRemindersForDelivery = async (deliveryDoc, { customNote, manual = false } = {}) => {
  const delivery = deliveryDoc?.leadId
    ? deliveryDoc
    : await Delivery.findById(deliveryDoc?._id || deliveryDoc).lean()
  if (!delivery) return { projectManager: {}, installer: {} }

  const lead = await Lead.findById(delivery.leadId).select('projectName jobId').lean()
  const settings = delivery.staffReminder || {}
  const ctx = await buildReminderContext(delivery, lead)
  const todayKey = calendarDateKeyInTz(new Date(), REMINDER_TZ)
  const reminderDateKey = manual ? `manual:${Date.now()}` : todayKey
  const skipDedupe = manual

  const [projectManager, installer] = await Promise.all([
    sendToRecipient({
      delivery,
      lead,
      role: 'project_manager',
      contact: delivery.projectManager,
      ctx,
      settings,
      reminderDateKey,
      customNote,
      skipDedupe,
    }),
    sendToRecipient({
      delivery,
      lead,
      role: 'installer',
      contact: delivery.installer,
      ctx,
      settings,
      reminderDateKey,
      customNote,
      skipDedupe,
    }),
  ])

  return { projectManager, installer }
}

const processDeliveryStaffReminderSweep = async () => {
  const now = new Date()
  const todayKey = calendarDateKeyInTz(now, REMINDER_TZ)
  const horizon = new Date(now.getTime() + 62 * 24 * 60 * 60 * 1000)

  const deliveries = await Delivery.find({
    deliveryDate: { $ne: null, $lte: horizon },
    status: { $nin: [...INELIGIBLE_STATUSES] },
    'staffReminder.enabled': { $ne: false },
  }).lean()

  let scanned = deliveries.length
  let sent = 0

  for (const delivery of deliveries) {
    const deliveryKey = calendarDateKeyInTz(new Date(delivery.deliveryDate), REMINDER_TZ)
    if (daysBetweenCalendarDates(todayKey, deliveryKey) < 0) continue
    if (!shouldSendReminderToday(delivery, todayKey, deliveryKey)) continue

    const result = await sendStaffRemindersForDelivery(delivery, { manual: false })
    if (result.projectManager?.email || result.projectManager?.sms) sent += 1
    if (result.installer?.email || result.installer?.sms) sent += 1
  }

  return { scanned, sent, todayKey }
}

const startDeliveryStaffReminderRunner = () => {
  if (runner) return
  const tick = () => {
    processDeliveryStaffReminderSweep().catch((err) => {
      console.error('[deliveryStaffReminder] sweep failed:', err.message)
    })
  }
  runner = setInterval(tick, 15 * 60 * 1000)
  setTimeout(tick, 30 * 1000)
}

const stopDeliveryStaffReminderRunner = () => {
  if (!runner) return
  clearInterval(runner)
  runner = null
}

module.exports = {
  buildReminderContext,
  buildStaffReminderBody,
  sendStaffRemindersForDelivery,
  processDeliveryStaffReminderSweep,
  startDeliveryStaffReminderRunner,
  stopDeliveryStaffReminderRunner,
  calendarDateKeyInTz,
  shouldSendReminderToday,
}