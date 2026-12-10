const DeliveryStaffContactDirectory = require('../models/DeliveryStaffContactDirectory')

const { DELIVERY_STAFF_CONTACT_ROLES } = DeliveryStaffContactDirectory

const normalizeEmbeddedContact = (raw) => {
  if (raw == null) return null
  if (typeof raw === 'string') {
    const name = String(raw).trim()
    return name ? { name, phone: '', email: '', directoryContactId: null } : null
  }
  const directoryContactId = raw.directoryContactId || raw.contactId || null
  const name = String(raw.name || '').trim()
  const phone = String(raw.phone || '').trim()
  const email = String(raw.email || '').trim().toLowerCase()
  if (!name && !phone && !email && !directoryContactId) return null
  return { directoryContactId, name, phone, email }
}

const upsertDirectoryFromEmbedded = async (role, contact, userId) => {
  if (!contact || !DELIVERY_STAFF_CONTACT_ROLES.includes(role)) return contact

  if (contact.directoryContactId) {
    await DeliveryStaffContactDirectory.findByIdAndUpdate(contact.directoryContactId, {
      $set: {
        ...(contact.name ? { name: contact.name } : {}),
        ...(contact.phone ? { phone: contact.phone } : {}),
        ...(contact.email ? { email: contact.email } : {}),
        lastUsedAt: new Date(),
        updatedBy: userId || null,
      },
    }).catch(() => {})
    return contact
  }

  if (!contact.email && !(contact.name && contact.phone)) return contact

  const filter = contact.email
    ? { role, email: contact.email }
    : { role, phone: contact.phone, name: contact.name }

  const doc = await DeliveryStaffContactDirectory.findOneAndUpdate(
    filter,
    {
      $set: {
        name: contact.name,
        phone: contact.phone,
        email: contact.email,
        lastUsedAt: new Date(),
        updatedBy: userId || null,
      },
      $setOnInsert: { role, createdBy: userId || null },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  )
  return { ...contact, directoryContactId: doc._id }
}

const normalizeStaffReminder = (raw = {}) => {
  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : true
  let daysBeforeStart = Number(raw.daysBeforeStart ?? raw.daysBefore ?? 3)
  if (!Number.isFinite(daysBeforeStart) || daysBeforeStart < 1) daysBeforeStart = 3
  if (daysBeforeStart > 60) daysBeforeStart = 60
  const dailyUntilDelivery =
    raw.dailyUntilDelivery !== undefined ? Boolean(raw.dailyUntilDelivery) : true
  let reminderDayOffsets = Array.isArray(raw.reminderDayOffsets)
    ? raw.reminderDayOffsets.map(Number).filter((n) => Number.isFinite(n) && n >= 0)
    : [3, 2, 1]
  if (!reminderDayOffsets.length) reminderDayOffsets = [3, 2, 1]
  const channels = {
    email: raw.channels?.email !== undefined ? Boolean(raw.channels.email) : true,
    sms: raw.channels?.sms !== undefined ? Boolean(raw.channels.sms) : true,
  }
  return { enabled, daysBeforeStart, dailyUntilDelivery, reminderDayOffsets, channels }
}

const applyStaffFieldsFromBody = async (body = {}, userId) => {
  const fields = {}
  if (body.projectManager !== undefined) {
    const normalized = normalizeEmbeddedContact(body.projectManager)
    fields.projectManager = normalized
      ? await upsertDirectoryFromEmbedded('project_manager', normalized, userId)
      : { name: '', phone: '', email: '', directoryContactId: null }
  }
  if (body.installer !== undefined) {
    const normalized = normalizeEmbeddedContact(body.installer)
    fields.installer = normalized
      ? await upsertDirectoryFromEmbedded('installer', normalized, userId)
      : { name: '', phone: '', email: '', directoryContactId: null }
  }
  if (body.staffReminder !== undefined) {
    fields.staffReminder = normalizeStaffReminder(body.staffReminder)
  }
  return fields
}

const contactHasChannel = (contact, channel) => {
  if (!contact) return false
  if (channel === 'email') return Boolean(String(contact.email || '').trim())
  if (channel === 'sms') return Boolean(String(contact.phone || '').trim())
  return false
}

module.exports = {
  DELIVERY_STAFF_CONTACT_ROLES,
  normalizeEmbeddedContact,
  upsertDirectoryFromEmbedded,
  normalizeStaffReminder,
  applyStaffFieldsFromBody,
  contactHasChannel,
}