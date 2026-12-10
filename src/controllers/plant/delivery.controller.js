const crypto = require('crypto')
const mongoose = require('mongoose')
const Delivery = require('../../models/Delivery')
const BundlePlan = require('../../models/BundlePlan')
const Bundle = require('../../models/Bundle')
const PackingListPlan = require('../../models/PackingListPlan')
const FreightBid = require('../../models/FreightBid')
const FreightCarrier = require('../../models/FreightCarrier')
const Lead = require('../../models/Lead')
const Customer = require('../../models/Customer')
const POOrder = require('../../models/POOrder')
const ShipperRequest = require('../../models/ShipperRequest')
const Vendor = require('../../models/Vendor')
const auditService = require('../../services/audit.service')
const notificationService = require('../../services/notification.service')
const { applyStaffFieldsFromBody } = require('../../utils/deliveryStaffContact.util')
const { sendStaffRemindersForDelivery } = require('../../services/delivery/deliveryStaffReminder.service')
const { assertPlantProjectAccess } = require('../../utils/plantProjectAccess')
const { getScopedLeadIds } = require('../../utils/plantAccessScope')
const { sendFreightBidRequestEmail, sendDeliveryConfirmationEmail } = require('../../services/email/mailer')
const { sendSms, isTwilioConfigured } = require('../../services/sms/sms.service')
const generateDeliveryNumber = require('../../utils/generateDeliveryNumber')
const { mapDeliveryForPdfExport } = require('../../utils/deliveryPdfMap.util')
const {
  generateDeliveryInfoPdf,
  generatePackingListPdf,
  generateInstructionsPdf,
} = require('../../utils/exportDelivery')
const {
  computeFreightEnvelopeDimensions,
  loadFreightLoadDetailsByLeadId,
  loadFreightLoadDetailsByBundlePlanId,
} = require('../../services/plant/freightLoadDetails.service')
const { CLIENT_URL } = require('../../config/env')
const { AUDIT_ACTIONS, FREIGHT_BID_STATUSES } = require('../../config/constants')
const {
  parseFlexibleDate,
  buildRescheduleReasonText,
} = require('../../utils/deliveryReschedule.util')
const { resolveLeadByProjectRef } = require('../../utils/projectRef')
const { SHIPPER_REQUEST_LATEST_FIRST_SORT } = require('../../utils/shipperRequestSort')
const {
  mapPlantFreightBidRow,
  mapSelectedFreightBidDetails,
} = require('../../utils/freightBidDisplay')
const { success, created, notFound, forbidden, badRequest } = require('../../utils/apiResponse')
const asyncHandler = require('../../utils/asyncHandler')

// Fulfillment sub-flow, in order, once a delivery is confirmed/carrier-selected:
// material_prepared -> loaded -> picked_up -> in_transit -> staged -> dispatched_to_site ->
// delivered. Each step also allows jumping straight to a later step (dropdown lets plant staff
// correct a missed step) and to delayed/cancelled at any point.
const DELIVERY_STATUS_TRANSITIONS = {
  draft: ['scheduled', 'cancelled'],
  bidding_sent: ['scheduled', 'cancelled'],
  carrier_selected: ['scheduled', 'confirmed', 'material_prepared', 'in_transit', 'delivered', 'delayed', 'cancelled'],
  scheduled: ['confirmed', 'material_prepared', 'in_transit', 'delivered', 'delayed', 'cancelled'],
  confirmed: ['material_prepared', 'loaded', 'picked_up', 'in_transit', 'delivered', 'delayed', 'cancelled'],
  material_prepared: ['loaded', 'picked_up', 'in_transit', 'delivered', 'delayed', 'cancelled'],
  loaded: ['picked_up', 'in_transit', 'delivered', 'delayed', 'cancelled'],
  picked_up: ['in_transit', 'delivered', 'delayed', 'cancelled'],
  in_transit: ['staged', 'dispatched_to_site', 'delivered', 'delayed', 'cancelled'],
  delayed: [
    'scheduled', 'confirmed', 'material_prepared', 'loaded', 'picked_up', 'in_transit',
    'staged', 'dispatched_to_site', 'delivered', 'cancelled',
  ],
  staged: ['dispatched_to_site', 'delivered', 'partial_received', 'received', 'cancelled'],
  dispatched_to_site: ['delivered', 'partial_received', 'received', 'cancelled'],
  delivered: ['partial_received', 'received'],
  partial_received: ['received'],
}

const DELIVERY_RESCHEDULE_BLOCKED_STATUSES = new Set(['cancelled', 'delivered'])
const DELIVERY_EDIT_BLOCKED_STATUSES = new Set(['cancelled', 'delivered'])
const DELIVERY_POST_AWARD_STATUSES = new Set([
  'carrier_selected',
  'scheduled',
  'confirmed',
  'material_prepared',
  'loaded',
  'picked_up',
  'in_transit',
  'dispatched_to_site',
  'delayed',
])
// Granular fulfillment steps still roll up into "inTransit" for coarse stat blocks in this file.
const IN_TRANSIT_ROLLUP_STATUSES = new Set([
  'material_prepared', 'loaded', 'picked_up', 'in_transit', 'dispatched_to_site',
])
const DELIVERY_POST_AWARD_LOCKED_BODY_KEYS = new Set([
  'weight',
  'dimensions',
  'metalType',
  'packageCount',
  'bidDeadline',
  'loadDescription',
])
const DELIVERY_EDIT_BODY_KEYS = [
  'description',
  'loadDescription',
  'weight',
  'dimensions',
  'metalType',
  'packageCount',
  'loadingEquipment',
  'bidDeadline',
  'documentUrl',
  'pickupLocation',
  'pickupLocationData',
  'deliveryLocation',
  'deliveryLocationData',
  'pickupDate',
  'pickupTime',
  'deliveryDate',
  'deliveryTime',
  'timeWindowStart',
  'timeWindowEnd',
  'timings',
  'receivingPoc',
  'pickupContactPhone',
  'specialRequirements',
  'additionalNotes',
]
const STAFF_DELIVERY_BODY_KEYS = ['projectManager', 'installer', 'staffReminder']

const formatDeliveryTimeWindow = (start = '', end = '') => {
  const s = String(start || '').trim()
  const e = String(end || '').trim()
  if (s && e) return `${s} - ${e}`
  return s || e || ''
}

const makeDeliveryStatusHistory = (delivery) => {
  const rows = Array.isArray(delivery?.statusHistory) ? [...delivery.statusHistory] : []
  if (!rows.length && delivery?.status) {
    rows.push({
      status: delivery.status,
      changedAt: delivery.createdAt || new Date(),
    })
  }
  return rows
    .map((row) => ({
      status: row.status,
      changedAt: row.changedAt,
      changedBy: row.changedBy || null,
      description: row.description || '',
    }))
    .sort((a, b) => new Date(a.changedAt || 0).getTime() - new Date(b.changedAt || 0).getTime())
}

const getAssignedLeadIds = (req) => getScopedLeadIds(req)

const normalizeCoordinates = (coords = {}) => ({
  lat: coords.lat != null ? Number(coords.lat) : null,
  lng: coords.lng != null ? Number(coords.lng) : null,
})

const normalizeLocationData = (location = {}) => ({
  address: String(location.address || '').trim(),
  coordinates: normalizeCoordinates(location.coordinates || {}),
})

const buildDeliveryFieldsFromBody = (body = {}) => {
  const fields = {}

  if (body.description !== undefined) {
    fields.description = String(body.description || '').trim()
  }
  if (body.loadDescription !== undefined) {
    fields.loadDescription = String(body.loadDescription || '').trim()
  }
  if (body.weight !== undefined) {
    fields.loadWeight = body.weight != null ? Number(body.weight) : null
  }
  if (body.dimensions !== undefined) {
    fields.dimensions = {
      lengthFeet: body.dimensions?.lengthFeet != null ? Number(body.dimensions.lengthFeet) : null,
      widthFeet: body.dimensions?.widthFeet != null ? Number(body.dimensions.widthFeet) : null,
      heightFeet: body.dimensions?.heightFeet != null ? Number(body.dimensions.heightFeet) : null,
    }
  }
  if (body.metalType !== undefined) {
    fields.materialType = String(body.metalType || '').trim()
  }
  if (body.packageCount !== undefined) {
    fields.packageCount = body.packageCount != null ? Number(body.packageCount) : null
  }
  if (body.loadingEquipment !== undefined) {
    fields.loadingEquipment = Array.isArray(body.loadingEquipment)
      ? body.loadingEquipment.map((v) => String(v || '').trim()).filter(Boolean)
      : []
  }
  if (body.bidDeadline !== undefined) {
    fields.bidDeadline = body.bidDeadline ? new Date(body.bidDeadline) : null
  }
  if (body.documentUrl !== undefined) {
    fields.documentUrl = String(body.documentUrl || '').trim()
  }
  if (body.pickupLocation !== undefined) {
    fields.pickupLocation = String(body.pickupLocation || '').trim()
  }
  if (body.pickupLocationData !== undefined) {
    fields.pickupLocationData = normalizeLocationData(body.pickupLocationData || {})
  }
  if (body.deliveryLocation !== undefined) {
    fields.deliveryLocation = String(body.deliveryLocation || '').trim()
  }
  if (body.deliveryLocationData !== undefined) {
    fields.deliveryLocationData = normalizeLocationData(body.deliveryLocationData || {})
  }
  if (body.pickupDate !== undefined) {
    fields.pickupDate = body.pickupDate ? new Date(body.pickupDate) : null
  }
  if (body.pickupTime !== undefined) {
    fields.pickupTime = String(body.pickupTime || '').trim()
  }
  if (body.deliveryDate !== undefined) {
    fields.deliveryDate = body.deliveryDate ? new Date(body.deliveryDate) : null
  }
  if (body.deliveryTime !== undefined) {
    fields.deliveryTime = String(body.deliveryTime || '').trim()
  }
  if (body.timeWindowStart !== undefined) {
    fields.timeWindowStart = String(body.timeWindowStart || '').trim()
  }
  if (body.timeWindowEnd !== undefined) {
    fields.timeWindowEnd = String(body.timeWindowEnd || '').trim()
  }
  if (body.timings !== undefined) {
    fields.timings = String(body.timings || '').trim()
  }
  if (body.receivingPoc !== undefined) {
    fields.receivingPoc = String(body.receivingPoc || '').trim()
  }
  if (body.pickupContactPhone !== undefined) {
    fields.pickupContactPhone = String(body.pickupContactPhone || '').trim()
  }
  if (body.specialRequirements !== undefined) {
    fields.specialRequirements = String(body.specialRequirements || '').trim()
  }
  if (body.additionalNotes !== undefined) {
    fields.additionalNotes = String(body.additionalNotes || '').trim()
  }

  if (
    fields.timeWindowStart !== undefined ||
    fields.timeWindowEnd !== undefined
  ) {
    const start = fields.timeWindowStart
    const end = fields.timeWindowEnd
    if (fields.timings === undefined && (start || end)) {
      fields.timings = formatDeliveryTimeWindow(start, end)
    }
    if (fields.deliveryTime === undefined && start) {
      fields.deliveryTime = start
    }
  }

  return fields
}

const toRounded = (value) => {
  if (!Number.isFinite(Number(value))) return null
  return Math.round(Number(value) * 100) / 100
}

const getSubmittedBidAmount = (row) => {
  const rawAmount = row?.quotedAmount
  if (rawAmount == null || rawAmount === '') return null

  const amount = Number(rawAmount)
  if (!Number.isFinite(amount)) return null

  const status = String(row?.status || '').trim().toLowerCase()
  // sent / resubmit_requested never have an active bid amount on the row
  if (status === 'sent' || status === 'resubmit_requested') return null

  return amount
}

const toObjectId = (val) => {
  if (!val) return null
  if (!mongoose.Types.ObjectId.isValid(String(val))) return null
  return new mongoose.Types.ObjectId(String(val))
}

const normalizeDateOnly = (value) => {
  if (!value) return null
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return null
  return d
}

const startOfDay = (date) => {
  const d = new Date(date)
  d.setHours(0, 0, 0, 0)
  return d
}

const endOfDay = (date) => {
  const d = new Date(date)
  d.setHours(23, 59, 59, 999)
  return d
}

const buildDeliverySearchFilter = (search) => {
  const keyword = String(search || '').trim()
  if (!keyword) return null
  const rx = new RegExp(keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  return {
    $or: [
      { deliveryNumber: rx },
      { description: rx },
      { loadDescription: rx },
      { pickupLocation: rx },
      { deliveryLocation: rx },
      { deliveryTime: rx },
      { receivingPoc: rx },
      { loadingEquipment: rx },
      { materialType: rx },
    ],
  }
}

const buildDeliveryBaseFilter = ({
  status,
  projectId,
  customerId,
  fromDate,
  toDate,
}) => {
  const filter = {}

  if (status) filter.status = status

  const projectObjectId = toObjectId(projectId)
  if (projectObjectId) filter.leadId = projectObjectId

  const dateFrom = normalizeDateOnly(fromDate)
  const dateTo = normalizeDateOnly(toDate)
  if (dateFrom || dateTo) {
    filter.deliveryDate = {}
    if (dateFrom) filter.deliveryDate.$gte = startOfDay(dateFrom)
    if (dateTo) filter.deliveryDate.$lte = endOfDay(dateTo)
  }

  if (customerId) {
    const customerObjectId = toObjectId(customerId)
    filter._customerId = customerObjectId
  }

  return filter
}

const isFreightBidStatusFilter = (status) =>
  Boolean(status && FREIGHT_BID_STATUSES.includes(String(status).trim()))

const appendFreightBidStatusPipeline = (pipeline, bidStatus) => {
  pipeline.push({
    $lookup: {
      from: 'freightbids',
      localField: '_id',
      foreignField: 'deliveryId',
      as: 'bidStatusDocs',
    },
  })

  if (bidStatus === 'selected') {
    pipeline.push({
      $match: {
        $or: [
          { selectedCarrierBidId: { $ne: null } },
          { 'bidStatusDocs.status': 'selected' },
        ],
      },
    })
    return
  }

  pipeline.push({
    $match: { 'bidStatusDocs.status': bidStatus },
  })
}

const mapDeliveryListRow = (delivery) => {
  const selectedBid = delivery.selectedCarrierBidId || null
  const carrier = selectedBid?.carrierId || null
  const lead = delivery.leadId || null
  const customer = lead?.customerId || null
  const shipperVendor = delivery._shipperVendor || null

  return {
    _id: delivery._id,
    requestId: delivery._id,
    deliveryNumber: delivery.deliveryNumber,
    status: delivery.status,
    deliveryTime: delivery.deliveryTime || null,
    project: lead
      ? {
          _id: lead._id,
          jobId: lead.jobId || '',
          projectName: lead.projectName || '',
        }
      : null,
    customer: customer
      ? {
          _id: customer._id,
          name: `${customer.firstName || ''} ${customer.lastName || ''}`.trim(),
          email: customer.email || '',
        }
      : null,
    shipperVendor: shipperVendor
      ? {
          _id: shipperVendor._id,
          vendorName: shipperVendor.vendorName || '',
          vendorCode: shipperVendor.vendorCode || '',
        }
      : null,
    carrier: carrier
      ? {
          _id: carrier._id,
          carrierName: carrier.carrierName || '',
        }
      : null,
    description: delivery.loadDescription || delivery.description || '',
    pickupLocation: delivery.pickupLocation || delivery.pickupLocationData?.address || '',
    deliveryLocation: delivery.deliveryLocation || delivery.deliveryLocationData?.address || '',
    awardedBidAmount: selectedBid?.quotedAmount ?? null,
    loadSize: {
      weight: delivery.loadWeight ?? null,
      dimensions: delivery.dimensions || {},
      packageCount: delivery.packageCount ?? null,
    },
    poc: {
      receivingPoc: delivery.receivingPoc || '',
      pickupContactPhone: delivery.pickupContactPhone || '',
    },
    equipment: delivery.loadingEquipment || [],
    pickupDate: delivery.pickupDate,
    deliveryDate: delivery.deliveryDate,
    createdAt: delivery.createdAt,
    updatedAt: delivery.updatedAt,
  }
}

const SELECTED_DELIVERY_STATUSES = [
  'carrier_selected',
  'scheduled',
  'confirmed',
  'material_prepared',
  'loaded',
  'picked_up',
  'in_transit',
  'staged',
  'dispatched_to_site',
  'delayed',
  'delivered',
]

const CALENDAR_DELIVERY_STATUSES = SELECTED_DELIVERY_STATUSES

const resolveCalendarDate = (delivery) => delivery.deliveryDate || delivery.pickupDate || null

const fetchShipperVendorsByLeadIds = async (leadIds) => {
  if (!leadIds.length) return new Map()
  const requests = await ShipperRequest.find({
    leadId: { $in: leadIds },
    status: { $in: ['approved', 'submitted', 'comparison_completed', 'comparison_failed', 'sent', 'resubmit_requested'] },
  })
    .populate('vendorId', 'vendorName vendorCode')
    .sort({ updatedAt: -1 })
    .lean()

  const map = new Map()
  for (const row of requests) {
    const key = String(row.leadId)
    if (map.has(key)) continue

  // Prefer approved vendor, then latest non-rejected request.
    if (row.status === 'approved' && row.vendorId) {
      map.set(key, row.vendorId)
    }
  }

  for (const row of requests) {
    const key = String(row.leadId)
    if (!map.has(key) && row.vendorId) {
      map.set(key, row.vendorId)
    }
  }

  return map
}

const buildDeliveryStats = (deliveries) => {
  const counts = {
    totalCount: deliveries.length,
    draftCount: 0,
    scheduledCount: 0,
    confirmedCount: 0,
    inTransitCount: 0,
    deliveredCount: 0,
    delayedCount: 0,
    cancelledCount: 0,
  }

  // 'staged' is folded in here too (in addition to the shared IN_TRANSIT_ROLLUP_STATUSES) so this
  // bucket sum stays in sync with totalCount — there's no separate stagedCount in this stat block.
  for (const d of deliveries) {
    if (d.status === 'draft') counts.draftCount += 1
    if (d.status === 'scheduled') counts.scheduledCount += 1
    if (d.status === 'confirmed' || d.status === 'carrier_selected') counts.confirmedCount += 1
    if (IN_TRANSIT_ROLLUP_STATUSES.has(d.status) || d.status === 'staged') counts.inTransitCount += 1
    if (d.status === 'delivered') counts.deliveredCount += 1
    if (d.status === 'delayed') counts.delayedCount += 1
    if (d.status === 'cancelled') counts.cancelledCount += 1
  }

  return counts
}

const buildFreightAutofill = (bundlePlan, packingListPlan, bundles, loadDetails = {}) => {
  const totalWeight = bundles.reduce((sum, row) => sum + Number(row.totalWeight || 0), 0)
  const envelope = computeFreightEnvelopeDimensions(
    bundles,
    loadDetails.packingLists || []
  )
  const bundleTypes = [...new Set(bundles.map((row) => row.bundleType).filter(Boolean))]

  const loadDescription = `${bundles.length} bundle(s) for bundle plan ${bundlePlan.planNumber || ''}`.trim()

  return {
    loadDescription,
    weight: toRounded(totalWeight),
    dimensions: {
      lengthFeet: toRounded(envelope.lengthFeet),
      widthFeet: toRounded(envelope.widthFeet),
      heightFeet: toRounded(envelope.heightFeet),
    },
    metalType: bundleTypes.join(', '),
    packageCount: packingListPlan?.totalBundles || bundles.length,
    bundlePlan: loadDetails.bundlePlan || null,
    packingListPlan: loadDetails.packingListPlan || null,
    bundles: loadDetails.bundles || [],
    packingLists: loadDetails.packingLists || [],
  }
}

const buildDeliveryBidStats = (bids) => {
  const withAmounts = bids
    .map((row) => ({ ...row, _normalizedBidAmount: getSubmittedBidAmount(row) }))
    .filter((row) => row._normalizedBidAmount != null)
  const sorted = [...withAmounts].sort((a, b) => a._normalizedBidAmount - b._normalizedBidAmount)

  const totalBids = bids.length
  const submittedBids = withAmounts.length
  const averageBid = submittedBids
    ? Math.round((withAmounts.reduce((sum, row) => sum + row._normalizedBidAmount, 0) / submittedBids) * 100) / 100
    : null

  const lowestBid = sorted[0] || null
  const highestBid = sorted[sorted.length - 1] || null
  const awardedBid = withAmounts.find((row) => String(row.status || '').trim().toLowerCase() === 'selected') || null

  let potentialSavings = null
  if (submittedBids > 0) {
    if (awardedBid && highestBid) {
      potentialSavings = Math.max(0, highestBid._normalizedBidAmount - awardedBid._normalizedBidAmount)
    } else if (lowestBid && highestBid) {
      // Pre-award: savings if plant picks lowest vs highest submitted bid
      potentialSavings = Math.max(0, highestBid._normalizedBidAmount - lowestBid._normalizedBidAmount)
    } else {
      potentialSavings = 0
    }
  }

  return {
    totalBids,
    submittedBids,
    averageBid,
    lowestBid,
    highestBid,
    awardedBid,
    potentialSavings,
  }
}

exports.getFreightAutofill = asyncHandler(async (req, res) => {
  const { bundlePlanId } = req.params
  const bundlePlan = await BundlePlan.findById(bundlePlanId).lean()
  if (!bundlePlan) return notFound(res, 'Bundle plan not found')

  const access = await assertPlantProjectAccess(bundlePlan.leadId, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  const [packingListPlan, bundles, loadDetails] = await Promise.all([
    PackingListPlan.findOne({ bundlePlanId }).lean(),
    Bundle.find({ bundlePlanId }).lean(),
    loadFreightLoadDetailsByBundlePlanId(bundlePlanId),
  ])

  return success(res, buildFreightAutofill(bundlePlan, packingListPlan, bundles, loadDetails))
})

exports.getFreightAutofillByProject = asyncHandler(async (req, res) => {
  const lead = await resolveLeadByProjectRef(req.params.projectId)
  if (!lead) return notFound(res, 'Project not found')

  const access = await assertPlantProjectAccess(lead._id, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  const bundlePlan = await BundlePlan.findOne({ leadId: lead._id, status: { $ne: 'cancelled' } })
    .sort({ updatedAt: -1 })
    .lean()
  if (!bundlePlan) return notFound(res, 'No bundle plan found for this project')

  const [packingListPlan, bundles, loadDetails] = await Promise.all([
    PackingListPlan.findOne({ bundlePlanId: bundlePlan._id }).lean(),
    Bundle.find({ bundlePlanId: bundlePlan._id }).lean(),
    loadFreightLoadDetailsByBundlePlanId(bundlePlan._id),
  ])

  return success(res, buildFreightAutofill(bundlePlan, packingListPlan, bundles, loadDetails))
})

exports.createDelivery = asyncHandler(async (req, res) => {
  const { leadId } = req.body
  const access = await assertPlantProjectAccess(leadId, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  // Retry on rare deliveryNumber collisions (concurrent creates)
  let delivery
  let deliveryNumber
  const maxAttempts = 5
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    deliveryNumber = await generateDeliveryNumber()
    try {
      const staffFields = await applyStaffFieldsFromBody(req.body, req.user._id)
      delivery = await Delivery.create({
        leadId,
        deliveryNumber,
        status: 'draft',
        statusHistory: [{ status: 'draft', changedAt: new Date(), changedBy: req.user._id, description: 'Delivery created and scheduled' }],
        ...buildDeliveryFieldsFromBody(req.body),
        ...staffFields,
      })
      break
    } catch (err) {
      const isDupDeliveryNumber =
        err?.code === 11000 &&
        (err?.keyPattern?.deliveryNumber || String(err?.message || '').includes('deliveryNumber'))
      if (!isDupDeliveryNumber || attempt === maxAttempts) throw err
    }
  }

  await auditService.log({
    type: 'plant',
    action: AUDIT_ACTIONS.DELIVERY_CREATED,
    leadId,
    customerId: access.lead.customerId,
    performedBy: req.user._id,
    metadata: { deliveryId: delivery._id, deliveryNumber: delivery.deliveryNumber },
  })

  return created(res, { delivery }, 'Freight request created')
})

exports.updateDelivery = asyncHandler(async (req, res) => {
  const { deliveryId } = req.params
  const body = req.body || {}

  const hasUpdates =
    DELIVERY_EDIT_BODY_KEYS.some((key) => body[key] !== undefined)
    || STAFF_DELIVERY_BODY_KEYS.some((key) => body[key] !== undefined)
  if (!hasUpdates) {
    return badRequest(res, 'At least one editable field is required')
  }

  const delivery = await Delivery.findById(deliveryId)
  if (!delivery) return notFound(res, 'Freight request not found')

  const access = await assertPlantProjectAccess(delivery.leadId, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  if (DELIVERY_EDIT_BLOCKED_STATUSES.has(delivery.status)) {
    return badRequest(res, `Cannot edit a delivery with status ${delivery.status}`)
  }

  if (DELIVERY_POST_AWARD_STATUSES.has(delivery.status)) {
    const lockedAttempt = [...DELIVERY_POST_AWARD_LOCKED_BODY_KEYS].filter((key) => body[key] !== undefined)
    if (lockedAttempt.length) {
      return badRequest(
        res,
        `Cannot change load/bid fields after a carrier is selected: ${lockedAttempt.join(', ')}`
      )
    }
  }

  const fields = buildDeliveryFieldsFromBody(body)
  const staffFields = await applyStaffFieldsFromBody(body, req.user._id)

  if (
    fields.bidDeadline != null &&
    ['draft', 'bidding_sent'].includes(delivery.status) &&
    (Number.isNaN(fields.bidDeadline.getTime()) || fields.bidDeadline <= new Date())
  ) {
    return badRequest(res, 'bidDeadline must be a valid future date while bidding is open')
  }

  Object.assign(delivery, fields, staffFields)
  await delivery.save()

  if (
    fields.bidDeadline !== undefined &&
    delivery.status === 'bidding_sent' &&
    fields.bidDeadline
  ) {
    await FreightBid.updateMany(
      {
        deliveryId: delivery._id,
        status: { $in: ['sent', 'resubmit_requested'] },
      },
      { $set: { expiresAt: fields.bidDeadline } }
    )
  }

  await auditService.log({
    type: 'plant',
    action: AUDIT_ACTIONS.DELIVERY_EDITED,
    leadId: delivery.leadId,
    customerId: access.lead.customerId,
    performedBy: req.user._id,
    metadata: {
      deliveryId: delivery._id,
      deliveryNumber: delivery.deliveryNumber,
      updatedFields: Object.keys(fields),
    },
  })

  const updated = await Delivery.findById(delivery._id)
    .populate(DELIVERY_DETAIL_POPULATE)
    .lean()

  const payload = await buildDeliveryDetailPayload(updated, req.user._id)
  return success(res, payload, 'Freight request updated')
})

exports.getProjectDeliveries = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const access = await assertPlantProjectAccess(leadId, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  const deliveries = await Delivery.find({ leadId }).sort({ createdAt: -1 }).lean()
  const deliveryIds = deliveries.map((row) => row._id)
  const [bids, selectedBids] = await Promise.all([
    FreightBid.find({ deliveryId: { $in: deliveryIds } }).lean(),
    FreightBid.find({ _id: { $in: deliveries.map((row) => row.selectedCarrierBidId).filter(Boolean) } })
      .populate('carrierId', 'carrierName')
      .lean(),
  ])
  const selectedMap = new Map(selectedBids.map((row) => [String(row._id), row]))

  const bidsByDelivery = bids.reduce((acc, bid) => {
    const key = String(bid.deliveryId)
    if (!acc[key]) acc[key] = []
    acc[key].push(bid)
    return acc
  }, {})

  const rows = deliveries.map((delivery) => {
    const stats = buildDeliveryBidStats(bidsByDelivery[String(delivery._id)] || [])
    const selectedBid = delivery.selectedCarrierBidId ? selectedMap.get(String(delivery.selectedCarrierBidId)) : null
    const isSelected = Boolean(delivery.selectedCarrierBidId)
    return {
      requestId: delivery._id,
      deliveryId: delivery._id,
      projectName: access.lead.projectName || '',
      description: delivery.loadDescription || delivery.description || '',
      pickupLocation: delivery.pickupLocation || delivery.pickupLocationData?.address || '',
      deliveryLocation: delivery.deliveryLocation || delivery.deliveryLocationData?.address || '',
      pickupDate: delivery.pickupDate,
      deliveryDate: delivery.deliveryDate,
      carrier: selectedBid?.carrierId?.carrierName || null,
      averageBid: stats.averageBid,
      status: delivery.status,
      loadWeight: delivery.loadWeight,
      isSelected,
      hasSelectedCarrier: isSelected,
    }
  })

  const selectedDelivery = deliveries.find((delivery) => {
    return delivery.selectedCarrierBidId &&
      SELECTED_DELIVERY_STATUSES.includes(delivery.status)
  }) || deliveries.find((delivery) => delivery.selectedCarrierBidId) || null

  return success(res, {
    requests: rows,
    total: rows.length,
    selectedDeliveryId: selectedDelivery?._id || null,
  })
})

exports.sendDeliveryBids = asyncHandler(async (req, res) => {
  const { deliveryId } = req.params
  const { carrierIds, bidDeadline } = req.body
  const delivery = await Delivery.findById(deliveryId)
  if (!delivery) return notFound(res, 'Freight request not found')

  const access = await assertPlantProjectAccess(delivery.leadId, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  if (!Array.isArray(carrierIds) || carrierIds.length === 0) {
    return badRequest(res, 'carrierIds array is required')
  }

  const deadline = bidDeadline ? new Date(bidDeadline) : (delivery.bidDeadline || null)
  if (!deadline || Number.isNaN(deadline.getTime()) || deadline <= new Date()) {
    return badRequest(res, 'Valid future bidDeadline is required')
  }

  const uniqueCarrierIds = [...new Set(carrierIds.map((id) => String(id)))]
  const carriers = await FreightCarrier.find({
    _id: { $in: uniqueCarrierIds },
    status: 'active',
  }).select('_id carrierName email').lean()

  if (carriers.length !== uniqueCarrierIds.length) {
    const found = new Set(carriers.map((row) => String(row._id)))
    const invalidCarrierIds = uniqueCarrierIds.filter((id) => !found.has(id))
    return badRequest(res, 'Some carrierIds are invalid or inactive', { invalidCarrierIds })
  }

  const lead = await Lead.findById(delivery.leadId).select('projectName jobId customerId').lean()
  const loadDetails = await loadFreightLoadDetailsByLeadId(delivery.leadId)
  const sent = []
  const failures = []

  for (const carrier of carriers) {
    let bid = await FreightBid.findOne({ deliveryId: delivery._id, carrierId: carrier._id })
    if (!bid) {
      bid = await FreightBid.create({
        deliveryId: delivery._id,
        carrierId: carrier._id,
        token: crypto.randomBytes(32).toString('hex'),
        status: 'sent',
        expiresAt: deadline,
        sentAt: new Date(),
      })
    } else {
      bid.status = 'sent'
      bid.expiresAt = deadline
      bid.sentAt = new Date()
      bid.quotedAmount = null
      bid.carrierNotes = ''
      bid.submittedAt = null
      bid.selectedAt = null
      bid.resubmitNote = ''
      bid.resubmitRequestedAt = null
      bid.resubmitRequestedAmount = null
      bid.resubmitCount = 0
      await bid.save()
    }

    const bidUrl = `${CLIENT_URL}/carrier/${bid.token}`
    try {
      if (carrier.email) {
        await sendFreightBidRequestEmail({
          toEmail: carrier.email,
          carrierName: carrier.carrierName,
          projectName: lead?.projectName || '',
          jobId: lead?.jobId || '',
          deliveryNumber: delivery.deliveryNumber,
          bidDeadline: deadline,
          bidUrl,
          loadDescription: delivery.loadDescription || delivery.description || '',
          loadWeight: delivery.loadWeight,
          pickupLocation: delivery.pickupLocation || delivery.pickupLocationData?.address || '',
          deliveryLocation: delivery.deliveryLocation || delivery.deliveryLocationData?.address || '',
          bundles: loadDetails.bundles,
          packingLists: loadDetails.packingLists,
        })
      }
      sent.push({ bidId: bid._id, carrierId: carrier._id, carrierName: carrier.carrierName, expiresAt: bid.expiresAt })
    } catch (err) {
      failures.push({ carrierId: carrier._id, carrierName: carrier.carrierName, error: err.message })
    }
  }

  delivery.bidDeadline = deadline
  delivery.status = 'bidding_sent'
  delivery.statusHistory = [
    ...makeDeliveryStatusHistory(delivery),
    { status: 'bidding_sent', changedAt: new Date(), changedBy: req.user._id, description: 'Freight bid request sent to carriers' },
  ]
  await delivery.save()

  await auditService.log({
    type: 'plant',
    action: AUDIT_ACTIONS.FREIGHT_BIDS_SENT,
    leadId: delivery.leadId,
    customerId: lead?.customerId || null,
    performedBy: req.user._id,
    metadata: { deliveryId: delivery._id, carrierIds: sent.map((row) => row.carrierId), failedCarrierIds: failures.map((row) => row.carrierId) },
  })

  return success(res, { deliveryId: delivery._id, status: delivery.status, bidDeadline: delivery.bidDeadline, sent, failures })
})

exports.getDeliveryBids = asyncHandler(async (req, res) => {
  const { deliveryId } = req.params
  const sort = req.query.sort === 'high_to_low' ? 'high_to_low' : 'low_to_high'
  const delivery = await Delivery.findById(deliveryId).lean()
  if (!delivery) return notFound(res, 'Freight request not found')

  const access = await assertPlantProjectAccess(delivery.leadId, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  const bids = await FreightBid.find({ deliveryId })
    .populate('carrierId', 'carrierName')
    .lean()

  const stats = buildDeliveryBidStats(bids)
  const lowestId = stats.lowestBid?._id ? String(stats.lowestBid._id) : null

  const mapped = bids
    .map((row) => mapPlantFreightBidRow(row, {
      lowestId,
      bidAmount: getSubmittedBidAmount(row),
    }))

  mapped.sort((a, b) => {
    if (a.bidAmount == null && b.bidAmount == null) return 0
    if (a.bidAmount == null) return 1
    if (b.bidAmount == null) return -1
    return sort === 'high_to_low'
      ? Number(b.bidAmount) - Number(a.bidAmount)
      : Number(a.bidAmount) - Number(b.bidAmount)
  })

  return success(res, {
    requestId: delivery._id,
    projectName: access.lead.projectName || '',
    status: delivery.status,
    stats: {
      totalBids: stats.totalBids,
      submittedBids: stats.submittedBids,
      awardedBid: stats.awardedBid ? stats.awardedBid._normalizedBidAmount : null,
      averageBid: stats.averageBid,
      potentialSavings: stats.potentialSavings,
    },
    bidRange: {
      lowestBid: stats.lowestBid
        ? { bidId: stats.lowestBid._id, amount: stats.lowestBid._normalizedBidAmount, carrierId: stats.lowestBid.carrierId?._id || stats.lowestBid.carrierId, carrierName: stats.lowestBid.carrierId?.carrierName || '' }
        : null,
      highestBid: stats.highestBid
        ? { bidId: stats.highestBid._id, amount: stats.highestBid._normalizedBidAmount, carrierId: stats.highestBid.carrierId?._id || stats.highestBid.carrierId, carrierName: stats.highestBid.carrierId?.carrierName || '' }
        : null,
    },
    sort,
    bids: mapped,
  })
})

exports.sendDeliveryBidsByProject = asyncHandler(async (req, res) => {
  const lead = await resolveLeadByProjectRef(req.params.projectId)
  if (!lead) return notFound(res, 'Project not found')

  const access = await assertPlantProjectAccess(lead._id, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  const delivery = await Delivery.findOne({ leadId: lead._id }).sort({ createdAt: -1 })
  if (!delivery) return notFound(res, 'Freight request not found for this project')

  req.params.deliveryId = String(delivery._id)
  return exports.sendDeliveryBids(req, res)
})

exports.getDeliveryBidsByProject = asyncHandler(async (req, res) => {
  const lead = await resolveLeadByProjectRef(req.params.projectId)
  if (!lead) return notFound(res, 'Project not found')

  const access = await assertPlantProjectAccess(lead._id, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  const delivery = await Delivery.findOne({ leadId: lead._id }).sort({ createdAt: -1 }).lean()
  if (!delivery) return notFound(res, 'Freight request not found for this project')

  req.params.deliveryId = String(delivery._id)
  return exports.getDeliveryBids(req, res)
})

const DELIVERY_DETAIL_POPULATE = [
  {
    path: 'leadId',
    select: 'projectName jobId customerId',
    populate: { path: 'customerId', select: 'firstName lastName email phone location' },
  },
  {
    path: 'selectedCarrierBidId',
    select: 'quotedAmount carrierId status carrierNotes selectedAt submittedAt currency',
    populate: { path: 'carrierId', select: 'carrierName contactName phone email' },
  },
]

const buildShipperDetails = (vendor) => (
  vendor
    ? {
        vendorId: vendor._id,
        vendorName: vendor.vendorName || '',
        personName: vendor.contactName || '',
        number: vendor.phone || '',
        email: vendor.email || '',
      }
    : null
)

const buildSelectedBidDetails = (selectedBidDoc) => mapSelectedFreightBidDetails(selectedBidDoc)

const buildDeliveryFormDetails = (delivery) => ({
  description: delivery.description || '',
  loadDescription: delivery.loadDescription || '',
  loadWeight: delivery.loadWeight ?? null,
  dimensions: delivery.dimensions || {},
  materialType: delivery.materialType || '',
  packageCount: delivery.packageCount ?? null,
  loadingEquipment: delivery.loadingEquipment || [],
  bidDeadline: delivery.bidDeadline,
  documentUrl: delivery.documentUrl || '',
  pickupLocation: delivery.pickupLocation || '',
  pickupLocationData: delivery.pickupLocationData || {},
  deliveryLocation: delivery.deliveryLocation || '',
  deliveryLocationData: delivery.deliveryLocationData || {},
  pickupDate: delivery.pickupDate,
  pickupTime: delivery.pickupTime || '',
  deliveryDate: delivery.deliveryDate,
  deliveryTime: delivery.deliveryTime || '',
  timeWindowStart: delivery.timeWindowStart || delivery.deliveryTime || '',
  timeWindowEnd: delivery.timeWindowEnd || '',
  timings: delivery.timings || '',
  receivingPoc: delivery.receivingPoc || '',
  pickupContactPhone: delivery.pickupContactPhone || '',
  specialRequirements: delivery.specialRequirements || '',
  additionalNotes: delivery.additionalNotes || '',
  rescheduleHistory: (delivery.rescheduleHistory || []).map((row) => ({
    _id: row._id,
    date: row.date,
    timeWindowStart: row.timeWindowStart || '',
    timeWindowEnd: row.timeWindowEnd || '',
    reason: row.reason || '',
    additionalNotes: row.additionalNotes || '',
    rescheduledAt: row.rescheduledAt,
    rescheduledBy: row.rescheduledBy,
  })),
})

const buildDeliveryDetailPayload = async (delivery, plantUserId) => {
  const leadId = delivery.leadId?._id || delivery.leadId

  const [bundlePlan, packingListPlan, poOrder, latestShipperRequest, loadDetails] = await Promise.all([
    BundlePlan.findOne({ leadId, status: { $ne: 'cancelled' } })
      .sort({ updatedAt: -1 })
      .select('_id totalBundles totalWeight')
      .lean(),
    PackingListPlan.findOne({ leadId, status: { $ne: 'cancelled' } })
      .sort({ updatedAt: -1 })
      .select('_id totalPackingLists')
      .lean(),
    POOrder.findOne({ leadId, assignedTo: plantUserId, status: 'approved' })
      .sort({ createdAt: -1 })
      .select('assignedTo')
      .populate('assignedTo', 'name email phone')
      .lean(),
    ShipperRequest.findOne({
      leadId,
      status: 'approved',
    })
      .sort({ updatedAt: -1 })
      .select('vendorId')
      .populate('vendorId', 'vendorName contactName phone email')
      .lean(),
    loadFreightLoadDetailsByLeadId(leadId),
  ])

  const vendor =
    latestShipperRequest?.vendorId &&
    typeof latestShipperRequest.vendorId === 'object'
      ? latestShipperRequest.vendorId
      : null

  const carrier = delivery.selectedCarrierBidId?.carrierId || null
  const customer = delivery.leadId?.customerId || null
  const owner = poOrder?.assignedTo || null
  const shipperDetails = buildShipperDetails(vendor)
  const selectedBid = buildSelectedBidDetails(delivery.selectedCarrierBidId)

  return {
    delivery: {
      deliveryId: delivery._id,
      deliveryNumber: delivery.deliveryNumber,
      status: delivery.status,
      statusHistory: makeDeliveryStatusHistory(delivery),

      project: {
        leadId,
        projectName: delivery.leadId?.projectName || '',
        jobId: delivery.leadId?.jobId || '',
      },
      customer: customer
        ? {
            customerId: customer._id,
            customerName: `${customer.firstName || ''} ${customer.lastName || ''}`.trim(),
          }
        : null,

      formDetails: buildDeliveryFormDetails(delivery),

      deliverySchedule: {
        deliveryDate: delivery.deliveryDate,
        timeWindow: delivery.timings || formatDeliveryTimeWindow(
          delivery.timeWindowStart || delivery.deliveryTime,
          delivery.timeWindowEnd
        ),
        timeWindowStart: delivery.timeWindowStart || delivery.deliveryTime || '',
        timeWindowEnd: delivery.timeWindowEnd || '',
        pickupAddress: delivery.pickupLocation || delivery.pickupLocationData?.address || '',
        dropoffAddress: delivery.deliveryLocation || delivery.deliveryLocationData?.address || '',
      },

      deliveryInformation: {
        description: delivery.loadDescription || delivery.description || '',
        materialCategory: delivery.materialType || '',
        pickupDate: delivery.pickupDate,
      },

      shipperDetails,
      vendorDetails: shipperDetails,

      deliveryCompanyDetails: carrier
        ? {
            carrierId: carrier._id,
            carrierName: carrier.carrierName || '',
            personName: carrier.contactName || '',
            number: carrier.phone || '',
            email: carrier.email || '',
          }
        : null,

      selectedBid,

      internalOwner: owner
        ? {
            userId: owner._id,
            name: owner.name || '',
            email: owner.email || '',
            phone: owner.phone || '',
          }
        : null,

      siteCoordinationNotes: delivery.additionalNotes || '',
      siteInstructions: delivery.specialRequirements || '',
      equipmentRequirement: delivery.loadingEquipment || [],

      documents: {
        documentUrl: delivery.documentUrl || '',
        attachments: delivery.attachments || [],
      },
      confirmationEmailSent: !!delivery.confirmationEmailSent,
      confirmationEmailSentAt: delivery.confirmationEmailSentAt || null,

      deliveryTypeAndSize: {
        bundleCount: bundlePlan?.totalBundles ?? null,
        packageCount: packingListPlan?.totalPackingLists ?? (delivery.packageCount ?? null),
        totalWeight: bundlePlan?.totalWeight ?? delivery.loadWeight ?? null,
      },

      bundlePlan: loadDetails.bundlePlan,
      packingListPlan: loadDetails.packingListPlan,
      bundles: loadDetails.bundles,
      packingLists: loadDetails.packingLists,

      receivingPocDetails: {
        receivingPoc: delivery.receivingPoc || '',
        pickupContactPhone: delivery.pickupContactPhone || '',
        receivingPocEmail: delivery.receivingPocEmail || '',
        siteContact: delivery.siteContact || null,
      },

      projectManager: delivery.projectManager || null,
      installer: delivery.installer || null,
      staffReminder: delivery.staffReminder || null,
    },
  }
}

exports.getProjectConfirmedDelivery = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const access = await assertPlantProjectAccess(leadId, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  const delivery = await Delivery.findOne({
    leadId: access.lead._id,
    selectedCarrierBidId: { $ne: null },
    status: { $in: SELECTED_DELIVERY_STATUSES },
  })
    .sort({ updatedAt: -1 })
    .populate(DELIVERY_DETAIL_POPULATE)
    .lean()

  if (!delivery) {
    return notFound(res, 'No selected/confirmed delivery found for this project')
  }

  const payload = await buildDeliveryDetailPayload(delivery, req.user._id)
  return success(res, payload)
})

exports.getDeliveryDetail = asyncHandler(async (req, res) => {
  const delivery = await Delivery.findById(req.params.deliveryId)
    .populate(DELIVERY_DETAIL_POPULATE)
    .lean()
  if (!delivery) return notFound(res, 'Delivery not found')

  const leadId = delivery.leadId?._id || delivery.leadId
  const access = await assertPlantProjectAccess(leadId, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  const payload = await buildDeliveryDetailPayload(delivery, req.user._id)
  return success(res, payload)
})

exports.getFreightLoadStats = asyncHandler(async (req, res) => {
  const leadIds = await getAssignedLeadIds(req)
  if (!leadIds.length) {
    return success(res, {
      totalLoads: 0,
      requestedLoads: 0,
      bidsPending: 0,
      inTransit: 0,
      delivered: 0,
      totalSpent: 0,
    })
  }

  const deliveries = await Delivery.find({
    leadId: { $in: leadIds },
    status: { $ne: 'draft' },
  })
    .select('_id status selectedCarrierBidId')
    .lean()

  const deliveryIds = deliveries.map((d) => d._id)
  const bids = deliveryIds.length
    ? await FreightBid.find({ deliveryId: { $in: deliveryIds } }).select('deliveryId status').lean()
    : []
  const bidsByDelivery = bids.reduce((acc, row) => {
    const key = String(row.deliveryId)
    if (!acc[key]) acc[key] = []
    acc[key].push(row)
    return acc
  }, {})

  const selectedBidIds = deliveries.map((d) => d.selectedCarrierBidId).filter(Boolean)
  const selectedBids = selectedBidIds.length
    ? await FreightBid.find({ _id: { $in: selectedBidIds } }).select('_id quotedAmount').lean()
    : []
  const selectedBidMap = new Map(selectedBids.map((b) => [String(b._id), b]))

  let totalSpent = 0
  let bidsPending = 0
  for (const delivery of deliveries) {
    const selected = delivery.selectedCarrierBidId
      ? selectedBidMap.get(String(delivery.selectedCarrierBidId))
      : null
    if (selected?.quotedAmount != null) {
      totalSpent += Number(selected.quotedAmount) || 0
    }

    const rows = bidsByDelivery[String(delivery._id)] || []
    const hasSelected = rows.some((row) => row.status === 'selected')
    const hasSentOrSubmitted = rows.some((row) => row.status === 'sent' || row.status === 'submitted')
    if (!hasSelected && hasSentOrSubmitted) bidsPending += 1
  }

  return success(res, {
    totalLoads: deliveries.length,
    requestedLoads: deliveries.filter((d) => d.status !== 'cancelled').length,
    bidsPending,
    inTransit: deliveries.filter((d) => IN_TRANSIT_ROLLUP_STATUSES.has(d.status)).length,
    delivered: deliveries.filter((d) => d.status === 'delivered').length,
    totalSpent: Math.round(totalSpent * 100) / 100,
  })
})

const getFreightLoadsCommon = async (req, res, { awardedOnly }) => {
  const page = Math.max(1, Number(req.query.page) || 1)
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 20))
  const skip = (page - 1) * limit

  const bidStatusFilter = isFreightBidStatusFilter(req.query.status)
    ? String(req.query.status).trim()
    : null

  const baseFilter = buildDeliveryBaseFilter(req.query)
  // freight-loads/filters exposes bid statuses (sent, submitted, …); those are not Delivery.status values.
  if (bidStatusFilter) {
    delete baseFilter.status
  }
  if (!baseFilter.status) {
    // Freight loads view excludes unsent draft requests by default.
    baseFilter.status = { $ne: 'draft' }
  }

  const assignedLeadIds = await getAssignedLeadIds(req)
  if (!assignedLeadIds.length) {
    return success(res, { requests: [], total: 0, page, limit })
  }

  baseFilter.leadId = baseFilter.leadId || { $in: assignedLeadIds }
  if (baseFilter.leadId?.$in) {
    baseFilter.leadId = { $in: baseFilter.leadId.$in.filter((id) => assignedLeadIds.some((a) => String(a) === String(id))) }
  } else if (!assignedLeadIds.some((a) => String(a) === String(baseFilter.leadId))) {
    return success(res, { requests: [], total: 0, page, limit })
  }

  const searchFilter = buildDeliverySearchFilter(req.query.search)
  const searchKeyword = String(req.query.search || '').trim()
  const searchRx = searchKeyword
    ? new RegExp(searchKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    : null

  const customerFilterId = baseFilter._customerId
  delete baseFilter._customerId

  const pipeline = [{ $match: baseFilter }]
  pipeline.push({
    $lookup: {
      from: 'leads',
      localField: 'leadId',
      foreignField: '_id',
      as: 'leadDoc',
    },
  })
  pipeline.push({
    $unwind: '$leadDoc',
  })
  pipeline.push({
    $lookup: {
      from: 'customers',
      localField: 'leadDoc.customerId',
      foreignField: '_id',
      as: 'customerDoc',
    },
  })
  pipeline.push({
    $unwind: { path: '$customerDoc', preserveNullAndEmptyArrays: true },
  })

  if (customerFilterId) {
    pipeline.push({
      $match: { 'leadDoc.customerId': customerFilterId },
    })
  }

  // `search` matches delivery fields + project name / job id + customer name (client).
  if (searchFilter || searchRx) {
    pipeline.push({
      $match: {
        $or: [
          ...((searchFilter && searchFilter.$or) || []),
          ...(searchRx
            ? [
                { 'leadDoc.projectName': searchRx },
                { 'leadDoc.jobId': searchRx },
                { 'customerDoc.firstName': searchRx },
                { 'customerDoc.lastName': searchRx },
                { 'customerDoc.email': searchRx },
                {
                  $expr: {
                    $regexMatch: {
                      input: {
                        $trim: {
                          input: {
                            $concat: [
                              { $ifNull: ['$customerDoc.firstName', ''] },
                              ' ',
                              { $ifNull: ['$customerDoc.lastName', ''] },
                            ],
                          },
                        },
                      },
                      regex: searchKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
                      options: 'i',
                    },
                  },
                },
              ]
            : []),
        ],
      },
    })
  }

  if (bidStatusFilter) {
    appendFreightBidStatusPipeline(pipeline, bidStatusFilter)
  }

  pipeline.push({
    $lookup: {
      from: 'freightbids',
      localField: 'selectedCarrierBidId',
      foreignField: '_id',
      as: 'selectedBidDoc',
    },
  })
  pipeline.push({
    $unwind: { path: '$selectedBidDoc', preserveNullAndEmptyArrays: true },
  })
  pipeline.push({
    $lookup: {
      from: 'freightcarriers',
      localField: 'selectedBidDoc.carrierId',
      foreignField: '_id',
      as: 'selectedCarrierDoc',
    },
  })
  pipeline.push({
    $unwind: { path: '$selectedCarrierDoc', preserveNullAndEmptyArrays: true },
  })

  if (req.query.carrierId) {
    const carrierId = toObjectId(req.query.carrierId)
    if (!carrierId) return badRequest(res, 'Invalid carrierId')
    pipeline.push({ $match: { 'selectedCarrierDoc._id': carrierId } })
  }

  if (awardedOnly) {
    pipeline.push({
      $match: { selectedCarrierBidId: { $ne: null } },
    })
  }

  pipeline.push({ $sort: { createdAt: -1 } })

  const [rows, totalRows] = await Promise.all([
    Delivery.aggregate([...pipeline, { $skip: skip }, { $limit: limit }]),
    Delivery.aggregate([...pipeline, { $count: 'total' }]),
  ])

  const total = totalRows[0]?.total || 0
  const leadIds = [...new Set(rows.map((r) => r.leadId?._id || r.leadId).filter(Boolean).map(String))]
  const shipperMap = await fetchShipperVendorsByLeadIds(leadIds)

  const requests = rows.map((row) => {
    const mapped = mapDeliveryListRow({
      ...row,
      leadId: {
        _id: row.leadDoc?._id || row.leadId,
        projectName: row.leadDoc?.projectName || '',
        jobId: row.leadDoc?.jobId || '',
        customerId: row.customerDoc
          ? {
              _id: row.customerDoc._id,
              firstName: row.customerDoc.firstName || '',
              lastName: row.customerDoc.lastName || '',
              email: row.customerDoc.email || '',
            }
          : row.leadDoc?.customerId || null,
      },
      selectedCarrierBidId: row.selectedBidDoc
        ? {
            ...row.selectedBidDoc,
            carrierId: row.selectedCarrierDoc
              ? {
                  _id: row.selectedCarrierDoc._id,
                  carrierName: row.selectedCarrierDoc.carrierName || '',
                }
              : null,
          }
        : null,
      _shipperVendor: shipperMap.get(String(row.leadDoc?._id || row.leadId)) || null,
    })
    if (awardedOnly) {
      mapped.awardedCarrierId = mapped.carrier?._id || null
    }
    return mapped
  })

  return success(res, { requests, total, page, limit })
}

exports.getFreightLoads = asyncHandler(async (req, res) => {
  return getFreightLoadsCommon(req, res, { awardedOnly: false })
})

exports.getAwardedLoadStats = asyncHandler(async (req, res) => {
  const leadIds = await getAssignedLeadIds(req)
  if (!leadIds.length) {
    return success(res, {
      totalAwarded: 0,
      inTransit: 0,
      delivered: 0,
      totalSpent: 0,
    })
  }

  const deliveries = await Delivery.find({
    leadId: { $in: leadIds },
    selectedCarrierBidId: { $ne: null },
  })
    .select('status selectedCarrierBidId')
    .lean()

  const selectedBidIds = deliveries.map((d) => d.selectedCarrierBidId).filter(Boolean)
  const selectedBids = selectedBidIds.length
    ? await FreightBid.find({ _id: { $in: selectedBidIds } }).select('_id quotedAmount').lean()
    : []
  const selectedBidMap = new Map(selectedBids.map((b) => [String(b._id), b]))

  const totalSpent = deliveries.reduce((sum, d) => {
    const bid = d.selectedCarrierBidId ? selectedBidMap.get(String(d.selectedCarrierBidId)) : null
    return sum + (Number(bid?.quotedAmount) || 0)
  }, 0)

  return success(res, {
    totalAwarded: deliveries.length,
    inTransit: deliveries.filter((d) => IN_TRANSIT_ROLLUP_STATUSES.has(d.status)).length,
    delivered: deliveries.filter((d) => d.status === 'delivered').length,
    totalSpent: Math.round(totalSpent * 100) / 100,
  })
})

exports.getAwardedLoads = asyncHandler(async (req, res) => {
  return getFreightLoadsCommon(req, res, { awardedOnly: true })
})

exports.getDeliveryCalendar = asyncHandler(async (req, res) => {
  const leadIds = await getAssignedLeadIds(req)
  if (!leadIds.length) {
    return success(res, { dates: [] })
  }

  const baseFilter = buildDeliveryBaseFilter(req.query)
  const customerFilterId = baseFilter._customerId
  delete baseFilter._customerId
  if (baseFilter.deliveryDate) {
    const range = { ...baseFilter.deliveryDate }
    delete baseFilter.deliveryDate
    baseFilter.$or = [
      { deliveryDate: range },
      { deliveryDate: null, pickupDate: range },
    ]
  }
  baseFilter.leadId = baseFilter.leadId || { $in: leadIds }
  // Only fall back to the default calendar status set when the caller didn't ask for a specific
  // one — this used to unconditionally overwrite req.query.status, silently ignoring it.
  if (!baseFilter.status) baseFilter.status = { $in: CALENDAR_DELIVERY_STATUSES }
  if (baseFilter.leadId?.$in) {
    baseFilter.leadId = { $in: baseFilter.leadId.$in.filter((id) => leadIds.some((a) => String(a) === String(id))) }
  } else if (!leadIds.some((a) => String(a) === String(baseFilter.leadId))) {
    return success(res, { dates: [] })
  }

  const deliveries = await Delivery.find(baseFilter)
    .populate({
      path: 'leadId',
      select: 'projectName jobId customerId',
      populate: { path: 'customerId', select: 'firstName lastName email' },
    })
    .populate({
      path: 'selectedCarrierBidId',
      select: 'quotedAmount carrierId status',
      populate: { path: 'carrierId', select: 'carrierName' },
    })
    .sort({ deliveryDate: 1, deliveryTime: 1, createdAt: 1 })
    .lean()

  const filteredDeliveries = customerFilterId
    ? deliveries.filter((d) => String(d.leadId?.customerId?._id || d.leadId?.customerId) === String(customerFilterId))
    : deliveries

  // Filter out deliveries with no lead BEFORE stringifying — String(null) is the truthy string
  // "null", which .filter(Boolean) doesn't catch and then fails ObjectId casting downstream.
  const leadIdsInRows = [...new Set(
    filteredDeliveries.map((d) => d.leadId?._id || d.leadId).filter(Boolean).map(String)
  )]
  const shipperMap = await fetchShipperVendorsByLeadIds(leadIdsInRows)

  const grouped = new Map()
  for (const row of filteredDeliveries) {
    const calendarDate = resolveCalendarDate(row)
    const dateKey = calendarDate ? new Date(calendarDate).toISOString().slice(0, 10) : 'undated'
    if (!grouped.has(dateKey)) grouped.set(dateKey, [])
    grouped.get(dateKey).push({
      ...mapDeliveryListRow({
        ...row,
        _shipperVendor: shipperMap.get(String(row.leadId?._id || row.leadId)) || null,
      }),
      // Include full delivery source object for calendar detail usage
      delivery: row,
    })
  }

  const dates = [...grouped.entries()].map(([date, rows]) => ({
    date,
    totalDeliveries: rows.length,
    deliveries: rows,
  }))

  return success(res, { dates })
})

exports.getAllDeliveryStats = asyncHandler(async (req, res) => {
  const leadIds = await getAssignedLeadIds(req)
  if (!leadIds.length) {
    return success(res, {
      totalCount: 0,
      draftCount: 0,
      scheduledCount: 0,
      confirmedCount: 0,
      inTransitCount: 0,
      deliveredCount: 0,
      delayedCount: 0,
      cancelledCount: 0,
    })
  }

  const deliveries = await Delivery.find({ leadId: { $in: leadIds } }).select('status').lean()
  return success(res, buildDeliveryStats(deliveries))
})

exports.getAllDeliveries = asyncHandler(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1)
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 20))
  const skip = (page - 1) * limit

  const assignedLeadIds = await getAssignedLeadIds(req)
  if (!assignedLeadIds.length) {
    return success(res, { deliveries: [], total: 0, page, limit })
  }

  const baseFilter = buildDeliveryBaseFilter(req.query)
  baseFilter.leadId = baseFilter.leadId || { $in: assignedLeadIds }
  if (baseFilter.leadId?.$in) {
    baseFilter.leadId = { $in: baseFilter.leadId.$in.filter((id) => assignedLeadIds.some((a) => String(a) === String(id))) }
  } else if (!assignedLeadIds.some((a) => String(a) === String(baseFilter.leadId))) {
    return success(res, { deliveries: [], total: 0, page, limit })
  }

  const searchFilter = buildDeliverySearchFilter(req.query.search)

  const customerFilterId = baseFilter._customerId
  delete baseFilter._customerId

  const pipeline = [{ $match: baseFilter }]
  pipeline.push({
    $lookup: {
      from: 'leads',
      localField: 'leadId',
      foreignField: '_id',
      as: 'leadDoc',
    },
  })
  pipeline.push({ $unwind: '$leadDoc' })
  pipeline.push({
    $lookup: {
      from: 'customers',
      localField: 'leadDoc.customerId',
      foreignField: '_id',
      as: 'customerDoc',
    },
  })
  pipeline.push({ $unwind: { path: '$customerDoc', preserveNullAndEmptyArrays: true } })

  if (customerFilterId) {
    pipeline.push({
      $match: { 'customerDoc._id': customerFilterId },
    })
  }

  pipeline.push({
    $lookup: {
      from: 'freightbids',
      localField: 'selectedCarrierBidId',
      foreignField: '_id',
      as: 'selectedBidDoc',
    },
  })
  pipeline.push({ $unwind: { path: '$selectedBidDoc', preserveNullAndEmptyArrays: true } })
  pipeline.push({
    $lookup: {
      from: 'freightcarriers',
      localField: 'selectedBidDoc.carrierId',
      foreignField: '_id',
      as: 'selectedCarrierDoc',
    },
  })
  pipeline.push({ $unwind: { path: '$selectedCarrierDoc', preserveNullAndEmptyArrays: true } })

  if (req.query.carrierId) {
    const carrierId = toObjectId(req.query.carrierId)
    if (!carrierId) return badRequest(res, 'Invalid carrierId')
    pipeline.push({ $match: { 'selectedCarrierDoc._id': carrierId } })
  }

  if (searchFilter || req.query.search) {
    const keyword = String(req.query.search || '').trim()
    const rx = keyword
      ? new RegExp(keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      : null
    pipeline.push({
      $match: {
        $or: [
          ...((searchFilter && searchFilter.$or) || []),
          ...(rx
            ? [
                { 'leadDoc.projectName': rx },
                { 'leadDoc.jobId': rx },
                { 'customerDoc.firstName': rx },
                { 'customerDoc.lastName': rx },
                { 'customerDoc.email': rx },
                { 'selectedCarrierDoc.carrierName': rx },
              ]
            : []),
        ],
      },
    })
  }

  pipeline.push({ $sort: { createdAt: -1 } })

  const [rows, totalRows] = await Promise.all([
    Delivery.aggregate([...pipeline, { $skip: skip }, { $limit: limit }]),
    Delivery.aggregate([...pipeline, { $count: 'total' }]),
  ])
  const total = totalRows[0]?.total || 0

  const leadIds = [...new Set(rows.map((r) => r.leadDoc?._id || r.leadId).filter(Boolean).map(String))]
  const shipperMap = await fetchShipperVendorsByLeadIds(leadIds)

  const deliveries = rows.map((row) =>
    mapDeliveryListRow({
      ...row,
      leadId: {
        _id: row.leadDoc?._id || row.leadId,
        projectName: row.leadDoc?.projectName || '',
        jobId: row.leadDoc?.jobId || '',
        customerId: row.customerDoc
          ? {
              _id: row.customerDoc._id,
              firstName: row.customerDoc.firstName || '',
              lastName: row.customerDoc.lastName || '',
              email: row.customerDoc.email || '',
            }
          : null,
      },
      selectedCarrierBidId: row.selectedBidDoc
        ? {
            ...row.selectedBidDoc,
            carrierId: row.selectedCarrierDoc
              ? {
                  _id: row.selectedCarrierDoc._id,
                  carrierName: row.selectedCarrierDoc.carrierName || '',
                }
              : null,
          }
        : null,
      _shipperVendor: shipperMap.get(String(row.leadDoc?._id || row.leadId)) || null,
    })
  )

  return success(res, { deliveries, total, page, limit })
})

exports.rescheduleDelivery = asyncHandler(async (req, res) => {
  const { deliveryId } = req.params
  const {
    date,
    timeWindowStart,
    timeWindowEnd,
    additionalNotes,
  } = req.body

  const delivery = await Delivery.findById(deliveryId)
  if (!delivery) return notFound(res, 'Delivery not found')

  const access = await assertPlantProjectAccess(delivery.leadId, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  if (DELIVERY_RESCHEDULE_BLOCKED_STATUSES.has(delivery.status)) {
    return badRequest(res, `Cannot reschedule a delivery with status ${delivery.status}`)
  }

  const newDate = parseFlexibleDate(date)
  if (!newDate) return badRequest(res, 'Valid date is required')

  const start = String(timeWindowStart || '').trim()
  const end = String(timeWindowEnd || '').trim()
  const reasonResult = buildRescheduleReasonText(req.body)
  if (reasonResult.error) return badRequest(res, reasonResult.error)
  const reason = reasonResult.reason
  if (!start) return badRequest(res, 'timeWindowStart is required')
  if (!end) return badRequest(res, 'timeWindowEnd is required')

  const notes = additionalNotes !== undefined
    ? String(additionalNotes).trim()
    : delivery.additionalNotes

  const previousDate = delivery.deliveryDate

  delivery.deliveryDate = newDate
  delivery.deliveryTime = start
  delivery.timeWindowStart = start
  delivery.timeWindowEnd = end
  delivery.timings = formatDeliveryTimeWindow(start, end)
  delivery.additionalNotes = notes
  delivery.rescheduleHistory.push({
    previousDate,
    date: newDate,
    timeWindowStart: start,
    timeWindowEnd: end,
    reason,
    additionalNotes: notes,
    rescheduledAt: new Date(),
    rescheduledBy: req.user._id,
  })

  await delivery.save()

  await auditService.log({
    type: 'plant',
    action: AUDIT_ACTIONS.DELIVERY_RESCHEDULED,
    leadId: delivery.leadId,
    customerId: access.lead.customerId,
    performedBy: req.user._id,
    metadata: {
      deliveryId: delivery._id,
      deliveryNumber: delivery.deliveryNumber,
      date: newDate,
      timeWindowStart: start,
      timeWindowEnd: end,
      rescheduleReason: reason,
    },
  })

  const latestReschedule = delivery.rescheduleHistory[delivery.rescheduleHistory.length - 1]

  return success(res, {
    deliveryId: delivery._id,
    deliveryNumber: delivery.deliveryNumber,
    status: delivery.status,
    deliveryDate: delivery.deliveryDate,
    timeWindowStart: delivery.timeWindowStart,
    timeWindowEnd: delivery.timeWindowEnd,
    timings: delivery.timings,
    rescheduleReason: reason,
    additionalNotes: delivery.additionalNotes,
    reschedule: latestReschedule
      ? {
          _id: latestReschedule._id,
          previousDate: latestReschedule.previousDate,
          date: latestReschedule.date,
          timeWindowStart: latestReschedule.timeWindowStart,
          timeWindowEnd: latestReschedule.timeWindowEnd,
          reason: latestReschedule.reason,
          additionalNotes: latestReschedule.additionalNotes,
          rescheduledAt: latestReschedule.rescheduledAt,
          rescheduledBy: latestReschedule.rescheduledBy,
          acknowledged: latestReschedule.acknowledged,
        }
      : null,
    rescheduleHistory: delivery.rescheduleHistory,
  }, 'Delivery rescheduled')
})

exports.updateDeliveryStatus = asyncHandler(async (req, res) => {
  const { deliveryId } = req.params
  const { status } = req.body

  const delivery = await Delivery.findById(deliveryId)
  if (!delivery) return notFound(res, 'Delivery not found')

  const access = await assertPlantProjectAccess(delivery.leadId, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  const currentStatus = delivery.status
  if (currentStatus === status) {
    return success(res, { delivery }, 'Delivery status unchanged')
  }

  const allowed = DELIVERY_STATUS_TRANSITIONS[currentStatus] || []
  if (!allowed.includes(status)) {
    return badRequest(
      res,
      `Invalid status transition from ${currentStatus} to ${status}`,
      { allowedTransitions: allowed }
    )
  }

  delivery.status = status
  delivery.statusHistory = [
    ...makeDeliveryStatusHistory(delivery),
    { status, changedAt: new Date(), changedBy: req.user._id, description: `Status updated to ${status} by ${req.user.name || 'plant staff'}` },
  ]
  await delivery.save()

  // Customer-visible milestones only — the granular in-between steps (material_prepared, loaded,
  // picked_up) are internal plant workflow, not something a customer needs pinged about.
  const CUSTOMER_FACING_STATUSES = { in_transit: 'medium', delivered: 'high', delayed: 'high', cancelled: 'high' }
  if (CUSTOMER_FACING_STATUSES[status]) {
    const lead = await Lead.findById(delivery.leadId).select('customerId projectName').lean()
    if (lead?.customerId) {
      await notificationService.notify({
        customerId: lead.customerId,
        leadId: delivery.leadId,
        title: `Delivery ${status.replace('_', ' ')}`,
        body: `${delivery.deliveryNumber || 'Your delivery'} for ${lead.projectName || 'your project'} is now ${status.replace('_', ' ')}.`,
        type: 'delivery',
        priority: CUSTOMER_FACING_STATUSES[status],
        refId: delivery._id,
        refModel: 'Delivery',
      })
    }
  }

  return success(res, { delivery }, 'Delivery status updated')
})

const formatSmsPhone = (phone) => {
  if (!phone) return ''
  if (typeof phone === 'string') return phone.trim()
  const cc = String(phone.countryCode || '').trim()
  const num = String(phone.number || '').trim()
  if (!num) return ''
  return `${cc}${num}`.replace(/\s+/g, '')
}

exports.markDeliveryDelivered = asyncHandler(async (req, res) => {
  req.body.status = 'delivered'
  return exports.updateDeliveryStatus(req, res)
})

exports.sendDeliveryReminder = asyncHandler(async (req, res) => {
  const { deliveryId } = req.params
  const delivery = await Delivery.findById(deliveryId)
  if (!delivery) return notFound(res, 'Delivery not found')

  const access = await assertPlantProjectAccess(delivery.leadId, req)
  if (access.error) {
    if (access.code === 404) return notFound(res, access.error)
    return forbidden(res, access.error)
  }

  if (delivery.status === 'cancelled') {
    return badRequest(res, 'Cannot send a reminder for a cancelled delivery')
  }
  if (delivery.status === 'delivered') {
    return badRequest(res, 'Delivery is already marked delivered')
  }

  const [lead, customer] = await Promise.all([
    Lead.findById(delivery.leadId).select('projectName jobId customerId').lean(),
    Lead.findById(delivery.leadId).select('customerId').lean().then(async (l) => {
      if (!l?.customerId) return null
      return Customer.findById(l.customerId).select('firstName lastName email phone').lean()
    }),
  ])

  const channels = { email: false, sms: false, inApp: false }
  const reviewNotes = String(req.body?.message || req.body?.note || '').trim()
  const dateLabel = delivery.deliveryDate
    ? new Date(delivery.deliveryDate).toLocaleDateString('en-US')
    : 'TBD'
  const windowLabel = formatDeliveryTimeWindow(delivery.timeWindowStart, delivery.timeWindowEnd)

  if (customer?.email) {
    try {
      await sendDeliveryConfirmationEmail({
        toEmail: customer.email,
        customerName: `${customer.firstName || ''} ${customer.lastName || ''}`.trim(),
        projectName: lead?.projectName || '',
        jobId: lead?.jobId || '',
        deliveryNumber: delivery.deliveryNumber,
        deliveryDate: delivery.deliveryDate,
        timings: windowLabel || delivery.timings || '',
        deliveryLocation: delivery.deliveryLocation || '',
      })
      channels.email = true
    } catch (err) {
      console.error('[sendDeliveryReminder] email failed:', err.message)
    }
  }

  const smsTarget =
    formatSmsPhone(delivery.siteContact?.phone) ||
    String(delivery.pickupContactPhone || '').trim() ||
    formatSmsPhone(customer?.phone)

  if (smsTarget && isTwilioConfigured()) {
    try {
      const body = reviewNotes
        || `Reminder: delivery ${delivery.deliveryNumber || ''} for ${lead?.projectName || 'your project'} is scheduled ${dateLabel}${windowLabel ? ` (${windowLabel})` : ''}.`
      await sendSms({ to: smsTarget, body })
      channels.sms = true
    } catch (err) {
      console.error('[sendDeliveryReminder] sms failed:', err.message)
    }
  }

  if (customer?._id) {
    await notificationService.notify({
      customerId: customer._id,
      leadId: delivery.leadId,
      title: 'Delivery reminder',
      body:
        reviewNotes
        || `Delivery ${delivery.deliveryNumber || ''} is scheduled for ${dateLabel}${windowLabel ? `, ${windowLabel}` : ''}.`,
      type: 'delivery',
      priority: 'medium',
      refId: delivery._id,
      refModel: 'Delivery',
    })
    channels.inApp = true
  }

  const staffChannels = await sendStaffRemindersForDelivery(delivery.toObject(), {
    customNote: reviewNotes,
    manual: true,
  })
  const staffSent =
    staffChannels.projectManager?.email
    || staffChannels.projectManager?.sms
    || staffChannels.installer?.email
    || staffChannels.installer?.sms

  if (!channels.email && !channels.sms && !channels.inApp && !staffSent) {
    return badRequest(
      res,
      'No reminder channel available (customer or staff PM/installer email/SMS, or in-app)'
    )
  }

  await auditService.log({
    type: 'plant',
    action: AUDIT_ACTIONS.DELIVERY_REMINDER_SENT,
    leadId: delivery.leadId,
    customerId: customer?._id || access.lead.customerId,
    performedBy: req.user._id,
    metadata: {
      deliveryId: delivery._id,
      deliveryNumber: delivery.deliveryNumber,
      channels: { ...channels, staff: staffChannels },
    },
  })

  return success(
    res,
    { deliveryId: delivery._id, channels: { ...channels, staff: staffChannels } },
    'Delivery reminder sent'
  )
})

const loadPlantDeliveryExportContext = async (req, res) => {
  const delivery = await Delivery.findById(req.params.deliveryId).lean()
  if (!delivery) return { error: notFound(res, 'Delivery not found') }

  const access = await assertPlantProjectAccess(delivery.leadId, req)
  if (access.error) {
    if (access.code === 404) return { error: notFound(res, access.error) }
    return { error: forbidden(res, access.error) }
  }

  const lead = await Lead.findById(delivery.leadId).select('jobId projectName').lean()
  let carrier = null
  if (delivery.selectedCarrierBidId) {
    const bid = await FreightBid.findById(delivery.selectedCarrierBidId)
      .select('carrierId')
      .populate('carrierId', 'carrierName contactName phone email')
      .lean()
    carrier = bid?.carrierId || null
  }
  const loadDetails = await loadFreightLoadDetailsByLeadId(delivery.leadId)
  return { delivery, lead, carrier, loadDetails }
}

exports.getDeliveryDocuments = asyncHandler(async (req, res) => {
  const ctx = await loadPlantDeliveryExportContext(req, res)
  if (ctx.error) return ctx.error

  const { delivery } = ctx
  const base = `${req.baseUrl.replace(/\/$/, '')}/${delivery._id}/download`
  const fileAttachments = (delivery.attachments || []).map((url, i) => ({
    name: `Attachment ${i + 1}`,
    type: 'file',
    url,
  }))

  return success(res, {
    documents: [
      { name: 'Delivery Details PDF', type: 'pdf', url: base },
      { name: 'Packing List PDF', type: 'pdf', url: `${base}/packing-list` },
      { name: 'Instructions PDF', type: 'pdf', url: `${base}/instructions` },
      ...(delivery.documentUrl
        ? [{ name: 'Uploaded delivery document', type: 'file', url: delivery.documentUrl }]
        : []),
      ...fileAttachments,
    ],
  })
})

exports.downloadDeliveryDetailsPdf = asyncHandler(async (req, res) => {
  const ctx = await loadPlantDeliveryExportContext(req, res)
  if (ctx.error) return ctx.error

  const mapped = mapDeliveryForPdfExport(ctx.delivery, ctx.lead, ctx.carrier, ctx.loadDetails)
  const buffer = await generateDeliveryInfoPdf(mapped)
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="delivery-${ctx.delivery.deliveryNumber || ctx.delivery._id}-details.pdf"`
  )
  return res.send(buffer)
})

exports.downloadDeliveryPackingListPdf = asyncHandler(async (req, res) => {
  const ctx = await loadPlantDeliveryExportContext(req, res)
  if (ctx.error) return ctx.error

  const mapped = mapDeliveryForPdfExport(ctx.delivery, ctx.lead, ctx.carrier, ctx.loadDetails)
  const buffer = await generatePackingListPdf(
    mapped,
    ctx.loadDetails?.bundles || [],
    ctx.loadDetails?.packingLists || []
  )
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="delivery-${ctx.delivery.deliveryNumber || ctx.delivery._id}-packing-list.pdf"`
  )
  return res.send(buffer)
})

exports.downloadDeliveryInstructionsPdf = asyncHandler(async (req, res) => {
  const ctx = await loadPlantDeliveryExportContext(req, res)
  if (ctx.error) return ctx.error

  const mapped = mapDeliveryForPdfExport(ctx.delivery, ctx.lead, ctx.carrier, ctx.loadDetails)
  const buffer = await generateInstructionsPdf(mapped)
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="delivery-${ctx.delivery.deliveryNumber || ctx.delivery._id}-instructions.pdf"`
  )
  return res.send(buffer)
})
