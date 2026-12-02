const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3')
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner')
const { v4: uuidv4 } = require('uuid')
const bcrypt = require('bcryptjs')
const Customer = require('../models/Customer')
const Lead = require('../models/Lead')
const Message = require('../models/Message')
const CallSession = require('../models/CallSession')
const CallTurn = require('../models/CallTurn')
const ShipperRequest = require('../models/ShipperRequest')
const ConsolidatedBOM = require('../models/ConsolidatedBOM')
const auditService = require('../services/audit.service')
const leadListSocket = require('../services/leadListSocket.service')
const { syncLeadBuildings } = require('../services/leadBuilding.service')
const mailer = require('../services/email/mailer')
const generateCustomerId = require('../utils/generateCustomerId')
const { success, badRequest } = require('../utils/apiResponse')
const asyncHandler = require('../utils/asyncHandler')
const { alertPlantUsersForLead } = require('../utils/notifyPlantUsers')
const { messageSource } = require('../utils/messageSource')
const { enrichMessageForClient } = require('../utils/messageContent.util')
const { AUDIT_ACTIONS, CLOSED_STAGES } = require('../config/constants')
const env = require('../config/env')

const s3 = new S3Client({
  region: env.AWS_REGION,
  credentials: {
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
  },
})

const VENDOR_UPLOAD_ALLOWED_STATUSES = new Set(['sent', 'resubmit_requested', 'submitted'])

const buildVendorUploadSummary = (request) => {
  const isResubmit = request.status === 'resubmit_requested'
  const exceptionSummary = isResubmit ? request.vendorExceptionSummary || null : null
  const priorQuoteValue = exceptionSummary?.priorQuoteValue ?? null

  return {
    requestId: request._id,
    status: request.status,
    vendorName: request.vendorId?.vendorName || '',
    projectName: request.leadId?.projectName || '',
    jobId: request.leadId?.jobId || '',
    consolidatedBOMFileUrl: request.ourFileUrl || '',
    submittedFileUrl: request.submittedFileUrl || null,
    submittedFileName: request.submittedFileName || '',
    submittedAt: request.submittedAt || null,
    quoteValue: request.quoteValue ?? null,
    isResubmit,
    resubmitCount: request.resubmitCount || 0,
    resubmitRequestedAt: request.resubmitRequestedAt || null,
    resubmitNote: isResubmit ? request.manualReviewNote || '' : '',
    priorQuoteValue: isResubmit ? priorQuoteValue : null,
    requiresQuoteValue: true,
    exceptionSummary,
    submissionHistoryCount: Array.isArray(request.submissionHistory) ? request.submissionHistory.length : 0,
  }
}

exports.chatInit = asyncHandler(async (req, res) => {
  const { firstName, email, phone } = req.body
  const countryCode = String(req.body.countryCode || '+1').trim() || '+1'

  const normalizedEmail = email.toLowerCase().trim()
  const normalizedPhone = phone.replace(/\D/g, '').trim() || phone.trim()

  // 1. Try to find existing customer by email or phone
  let customer = await Customer.findOne({
    $or: [
      { email: normalizedEmail },
      { 'phone.number': normalizedPhone },
    ],
  })

  let isNewCustomer = false

  if (!customer) {
    // 2. Create new customer
    const customerId = await generateCustomerId()
    const hashedPassword = await bcrypt.hash(normalizedPhone, 12)

    customer = await Customer.create({
      customerId,
      firstName: firstName.trim(),
      email: normalizedEmail,
      phone: { number: normalizedPhone, countryCode },
      password: hashedPassword,
      source: 'chat',
    })
    isNewCustomer = true

    if (mailer.isEnquiryNotificationConfigured()) {
      try {
        await mailer.sendNewCustomerEnquiryNotification({
          customerName: firstName.trim(),
          customerEmail: normalizedEmail,
          customerPhone: normalizedPhone,
          countryCode,
          source: 'ai_chat',
        })
      } catch (err) {
        console.warn('[chatInit] Failed to send new customer enquiry notification:', err.message)
      }
    }
  }

  // 3. Check for any existing active (non-delivered) lead for this customer
  // This handles the case where a manually-added or imported lead matches
  const existingLead = await Lead.findOne({
    customerId: customer._id,
    lifecycleStatus: { $nin: CLOSED_STAGES },
  }).sort({ createdAt: -1 })

  let lead = existingLead

  if (!lead) {
    // 4. Create new lead
    lead = await Lead.create({
      customerId: customer._id,
      source: 'chat',
      lifecycleStatus: 'initial_contact',
      lifecycleHistory: [
        { stage: 'initial_contact', changedAt: new Date(), changedBy: null },
      ],
    })

    await auditService.log({
      type: 'lead',
      action: AUDIT_ACTIONS.LEAD_CREATED,
      leadId: lead._id,
      customerId: customer._id,
      performedBy: null,
      metadata: { source: 'chat', isNewCustomer },
    })

    await leadListSocket.emitLeadListCreated(lead._id, { trigger: 'chat_init' })
    await syncLeadBuildings(lead, { createdBy: null })

    const { notifyAdminsOfNewLead } = require('../utils/leadCreatedNotify.util')
    await notifyAdminsOfNewLead(lead, {
      customerId: customer._id,
      inbound: true,
      source: 'chat',
    }).catch(() => {})
    const { enqueueInquiryCallback } = require('../services/twilio/outboundCall.service')
    enqueueInquiryCallback({ lead, customer }).catch((err) => {
      console.warn('[VoiceOutbound] enqueue failed:', err.message)
    })
  }

  const { samFollowUpGreeting } = require('../services/ai/chat.service')
  const greeting = samFollowUpGreeting(customer.firstName)
  const oldOpener = await Message.findOne({
    leadId: lead._id,
    senderType: 'ai',
    origin: { $ne: 'call' },
    content: /I['’]m Alex|I am Alex/i,
  }).sort({ createdAt: 1 })
  if (oldOpener) {
    oldOpener.content = greeting
    await oldOpener.save()
  } else {
    const hasChat = await Message.exists({ leadId: lead._id, origin: { $ne: 'call' } })
    if (!hasChat) {
      await Message.create({
        leadId: lead._id,
        customerId: customer._id,
        senderType: 'ai',
        content: greeting,
        origin: 'chat',
      })
    }
  }

  return success(res, {
    customerId: customer._id,
    leadId: lead._id,
    customerName: customer.firstName,
    isReturning: !isNewCustomer,
    isHandedToSales: lead.isHandedToSales || false,
    isStaffChatActive: lead.isStaffChatActive || false,
    isQuoteReady: lead.isQuoteReady || false,
    isChatEnded: lead.isChatEnded || false,
  })
})

exports.getChatHistory = asyncHandler(async (req, res) => {
  const { leadId } = req.params

  const lead = await Lead.findById(leadId)
    .select('isChatEnded chatEndedAt isStaffChatActive isHandedToSales aiContextSummary aiContextSummaryUpdatedAt')
    .lean()
  if (!lead) return badRequest(res, 'Lead not found')

  const [messages, callSessions] = await Promise.all([
    Message.find({ leadId, origin: { $ne: 'call' } })
      .sort({ createdAt: 1 })
      .populate('senderId', 'name')
      .select('senderType senderId content attachments createdAt isRead origin callSessionId')
      .lean(),
    CallSession.find({ leadId, unknownCaller: { $ne: true } })
      .sort({ createdAt: 1 })
      .lean(),
  ])

  const mapRow = (m) =>
    enrichMessageForClient({
      senderType: m.senderType,
      content: m.content,
      attachments: m.attachments,
      createdAt: m.createdAt,
      isRead: m.isRead,
      origin: m.origin || 'chat',
      ...messageSource(m.origin),
      callSessionId: m.callSessionId || null,
      senderName: m.senderType === 'sales'
        ? m.senderId?.name || 'Sales'
        : m.senderType === 'admin'
          ? m.senderId?.name || 'Admin'
          : undefined,
    })

  const chatMessages = messages.map(mapRow)
  const sessionIds = callSessions.map((s) => s._id)
  const turns = sessionIds.length
    ? await CallTurn.find({ callSessionId: { $in: sessionIds } }).sort({ createdAt: 1 }).lean()
    : []
  const turnsBySession = new Map()
  for (const t of turns) {
    const key = String(t.callSessionId)
    if (!turnsBySession.has(key)) turnsBySession.set(key, [])
    turnsBySession.get(key).push({
      turnId: t._id,
      role: t.role,
      transcript: t.transcript,
      createdAt: t.createdAt,
    })
  }
  const sessions = callSessions.map((s) => {
    const sessionTurns = turnsBySession.get(String(s._id)) || []
    return {
      callSessionId: s._id,
      status: s.status,
      fromNumber: s.fromNumber,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      durationSeconds: s.durationSeconds,
      turnCount: sessionTurns.length,
      turns: sessionTurns,
    }
  })

  const isStaffChatActive = Boolean(lead.isStaffChatActive)
  const isHandedToSales = Boolean(lead.isHandedToSales)
  const summaryText = lead.aiContextSummary || ''

  return success(res, {
    isChatEnded: lead.isChatEnded || false,
    chatEndedAt: lead.chatEndedAt || null,
    isStaffChatActive,
    isHandedToSales,
    isAiActive: !lead.isChatEnded && !isStaffChatActive && !isHandedToSales,
    canCustomerSend: !lead.isChatEnded,
    messages: chatMessages,
    chat: {
      messageCount: chatMessages.length,
      messages: chatMessages,
    },
    call: {
      sessionCount: sessions.length,
      turnCount: turns.length,
      sessions,
    },
    summary: {
      text: summaryText,
      updatedAt: lead.aiContextSummaryUpdatedAt || null,
    },
  })
})

exports.getVendorUploadInfo = asyncHandler(async (req, res) => {
  const { token } = req.params
  const request = await ShipperRequest.findOne({ token })
    .populate('vendorId', 'vendorName')
    .populate('leadId', 'projectName jobId')
    .lean()

  if (!request) return badRequest(res, 'Invalid or expired upload link')

  if (!VENDOR_UPLOAD_ALLOWED_STATUSES.has(request.status)) {
    return badRequest(res, `This upload link is not active (status: ${request.status})`)
  }

  return success(res, buildVendorUploadSummary(request))
})

exports.getVendorUploadPresignedUrl = asyncHandler(async (req, res) => {
  const { token } = req.params
  const { fileName, fileType, folder = 'vendor-uploads' } = req.body
  if (!fileName || !fileType) return badRequest(res, 'fileName and fileType are required')

  const request = await ShipperRequest.findOne({ token }).lean()
  if (!request) return badRequest(res, 'Invalid or expired upload link')
  if (!VENDOR_UPLOAD_ALLOWED_STATUSES.has(request.status)) {
    return badRequest(res, `This upload link is not active (status: ${request.status})`)
  }

  const ext = fileName.split('.').pop()
  const key = `${folder}/${request._id}/${uuidv4()}.${ext}`
  const command = new PutObjectCommand({
    Bucket: env.AWS_S3_BUCKET,
    Key: key,
    ContentType: fileType,
  })

  const uploadUrl = await getSignedUrl(s3, command, { expiresIn: env.AWS_S3_PRESIGNED_URL_EXPIRES })
  const fileUrl = `https://${env.AWS_S3_BUCKET}.s3.${env.AWS_REGION}.amazonaws.com/${key}`

  return success(res, { uploadUrl, fileUrl, key })
})

exports.submitVendorUpload = asyncHandler(async (req, res) => {
  const { token } = req.params
  const { submittedFileUrl, submittedFileName, quoteValue } = req.body

  const request = await ShipperRequest.findOne({ token })
    .populate('vendorId', 'vendorName')
    .populate('leadId', 'projectName jobId customerId')

  if (!request) return badRequest(res, 'Invalid or expired upload link')
  if (!VENDOR_UPLOAD_ALLOWED_STATUSES.has(request.status)) {
    return badRequest(res, `This upload link is not active (status: ${request.status})`)
  }

  request.submittedFileUrl = submittedFileUrl.trim()
  request.submittedFileName = submittedFileName.trim()
  request.quoteValue = Number(quoteValue)
  request.submittedAt = new Date()
  request.status = 'submitted'
  request.vendorExceptionSummary = null
  request.comparisonStatus = 'idle'
  request.comparisonSummary = null
  request.comparisonError = null
  request.comparisonRanAt = null
  request.exceptions = []
  await request.save()

  const consolidatedBOM = await ConsolidatedBOM.findById(request.consolidatedBOMId).lean()
  const requestedVendorIds = (consolidatedBOM?.sentToVendors || []).map((v) => String(v.vendorId))

  let allVendorsSubmitted = false
  if (requestedVendorIds.length > 0) {
    const submittedRequests = await ShipperRequest.find({
      leadId: request.leadId._id,
      consolidatedBOMId: request.consolidatedBOMId,
      vendorId: { $in: requestedVendorIds },
      submittedFileUrl: { $ne: null },
    }).select('vendorId').lean()

    const submittedVendorIds = new Set(submittedRequests.map((r) => String(r.vendorId)))
    allVendorsSubmitted = requestedVendorIds.every((id) => submittedVendorIds.has(id))
  }

  await auditService.log({
    type: 'plant',
    action: AUDIT_ACTIONS.SHIPPER_FILE_SUBMITTED,
    leadId: request.leadId._id,
    customerId: request.leadId.customerId,
    performedBy: null,
    metadata: {
      shipperRequestId: request._id,
      consolidatedBOMId: request.consolidatedBOMId,
      vendorId: request.vendorId._id,
      vendorName: request.vendorId.vendorName,
      submittedFileName: request.submittedFileName,
      quoteValue: request.quoteValue,
    },
  })

  const shipperNotify = {
    title: 'Shipper file submitted',
    body: `${request.vendorId?.vendorName || 'Vendor'} submitted a shipper file for review.`,
    type: 'material_request',
    priority: 'medium',
    refId: request._id,
    refModel: 'ShipperRequest',
  }
  await alertPlantUsersForLead(request.leadId._id, {
    eventName: 'shipper_file_submitted',
    socketPayload: {
      leadId: request.leadId._id,
      requestId: request._id,
      vendorId: request.vendorId._id,
      vendorName: request.vendorId.vendorName,
      submittedAt: request.submittedAt,
      quoteValue: request.quoteValue,
    },
    notification: shipperNotify,
  })

  if (allVendorsSubmitted && consolidatedBOM && consolidatedBOM.status !== 'vendor_submitted') {
    await ConsolidatedBOM.findByIdAndUpdate(consolidatedBOM._id, { status: 'vendor_submitted' })

    await auditService.log({
      type: 'plant',
      action: AUDIT_ACTIONS.ALL_SHIPPERS_SUBMITTED,
      leadId: request.leadId._id,
      customerId: request.leadId.customerId,
      performedBy: null,
      metadata: {
        consolidatedBOMId: consolidatedBOM._id,
        vendorCount: requestedVendorIds.length,
      },
    })

    await alertPlantUsersForLead(request.leadId._id, {
      eventName: 'all_shipper_files_submitted',
      socketPayload: {
        leadId: request.leadId._id,
        consolidatedBOMId: consolidatedBOM._id,
        vendorCount: requestedVendorIds.length,
      },
      notification: {
        title: 'All shipper files submitted',
        body: `All ${requestedVendorIds.length} vendor shipper files are in — ready for review.`,
        type: 'material_request',
        priority: 'high',
        refId: consolidatedBOM._id,
        refModel: 'ConsolidatedBOM',
      },
    })
  }

  return success(res, {
    ...buildVendorUploadSummary(request),
    allVendorsSubmitted,
  }, 'Shipper file submitted')
})
