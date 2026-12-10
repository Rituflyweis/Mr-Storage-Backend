const DeliveryStaffContactDirectory = require('../../models/DeliveryStaffContactDirectory')
const asyncHandler = require('../../utils/asyncHandler')
const { success, badRequest } = require('../../utils/apiResponse')
const { upsertDirectoryFromEmbedded, normalizeEmbeddedContact } = require('../../utils/deliveryStaffContact.util')
const { DELIVERY_STAFF_CONTACT_ROLES } = require('../../models/DeliveryStaffContactDirectory')

exports.listDeliveryStaffContacts = asyncHandler(async (req, res) => {
  const role = String(req.query.role || '').trim()
  const filter = {}
  if (role) {
    if (!DELIVERY_STAFF_CONTACT_ROLES.includes(role)) {
      return badRequest(res, `role must be one of: ${DELIVERY_STAFF_CONTACT_ROLES.join(', ')}`)
    }
    filter.role = role
  }

  const search = String(req.query.search || '').trim()
  if (search) {
    const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }]
  }

  const contacts = await DeliveryStaffContactDirectory.find(filter)
    .sort({ lastUsedAt: -1, updatedAt: -1 })
    .limit(200)
    .lean()

  return success(res, { contacts })
})

exports.createDeliveryStaffContact = asyncHandler(async (req, res) => {
  const role = String(req.body.role || '').trim()
  if (!DELIVERY_STAFF_CONTACT_ROLES.includes(role)) {
    return badRequest(res, `role must be one of: ${DELIVERY_STAFF_CONTACT_ROLES.join(', ')}`)
  }

  const embedded = normalizeEmbeddedContact(req.body)
  if (!embedded?.name && !embedded?.email && !embedded?.phone) {
    return badRequest(res, 'name, phone, or email is required')
  }

  const saved = await upsertDirectoryFromEmbedded(role, embedded, req.user?._id)
  const contact = saved?.directoryContactId
    ? await DeliveryStaffContactDirectory.findById(saved.directoryContactId).lean()
    : null

  return success(res, { contact }, 'Contact saved')
})