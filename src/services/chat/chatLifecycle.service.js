const Lead = require('../../models/Lead')
const auditService = require('../audit.service')
const leadListSocket = require('../leadListSocket.service')
const { setLeadTemperatureManual } = require('../../utils/leadTemperature')
const { AUDIT_ACTIONS } = require('../../config/constants')

/** Lead detail + Open Chat — drive “Take over from Sam” and AI badges. */
const buildLeadDetailChatControl = (lead, customer) => {
  const isChatEnded = Boolean(lead?.isChatEnded)
  const isStaffChatActive = Boolean(lead?.isStaffChatActive)
  const isHandedToSales = Boolean(lead?.isHandedToSales)
  const isAiActive = !isChatEnded && !isStaffChatActive && !isHandedToSales
  const channel =
    lead?.source === 'messenger' || customer?.facebookPsid ? 'facebook' : 'website'

  return {
    isChatEnded,
    isStaffChatActive,
    isHandedToSales,
    isAiActive,
    canTakeOverFromAi: isAiActive,
    canEditCustomerName: !isChatEnded,
    channel,
  }
}

const formatChatStatus = (lead) => {
  const isChatEnded = Boolean(lead?.isChatEnded)
  const isStaffChatActive = Boolean(lead?.isStaffChatActive)
  const isHandedToSales = Boolean(lead?.isHandedToSales)
  const isAiActive = !isChatEnded && !isStaffChatActive && !isHandedToSales
  const customer = lead?.customerId && typeof lead.customerId === 'object' ? lead.customerId : null

  return {
    leadId: String(lead._id),
    isChatEnded,
    chatEndedAt: lead.chatEndedAt || null,
    chatEndedBy: lead.chatEndedBy || null,
    isStaffChatActive,
    isHandedToSales,
    isAiActive,
    canCustomerSend: !isChatEnded,
    canStaffSend: !isChatEnded,
    isCustomerOnline: Boolean(lead?.isOnline),
    channel: lead?.source === 'messenger' || customer?.facebookPsid ? 'facebook' : 'website',
    leadOnlineAt: lead?.onlineAt || null,
    leadLastSeenAt: lead?.lastSeenAt || null,
    customerOnline: customer
      ? {
          isOnline: Boolean(customer.isOnline),
          onlineAt: customer.onlineAt || null,
          lastSeenAt: customer.lastSeenAt || null,
        }
      : null,
  }
}

const getChatStatusByLeadId = async (leadId) => {
  const lead = await Lead.findById(leadId)
    .select('isChatEnded chatEndedAt chatEndedBy isStaffChatActive isHandedToSales isOnline onlineAt lastSeenAt customerId source')
    .populate('customerId', 'isOnline onlineAt lastSeenAt facebookPsid')
    .lean()
  if (!lead) return null
  return formatChatStatus(lead)
}

const broadcastStaffChatActive = (leadId, payload) => {
  if (!global.io) return
  const adminNS = global.io.of('/admin')
  const chatNS = global.io.of('/chat')
  const room = `lead:${leadId}`
  adminNS.to(room).emit('staff_chat_active', payload)
  chatNS.to(room).emit('staff_chat_active', payload)
}

/**
 * First staff message (admin or sales) cuts off AI. Admin can manage manually without assigning sales.
 */
const activateStaffChat = async (leadId, { userId, role, staffName }) => {
  const lead = await Lead.findById(leadId)
    .select('isStaffChatActive isHandedToSales isChatEnded customerId')
    .lean()
  if (!lead || lead.isChatEnded) return { activated: false }

  const wasAiActive = !lead.isStaffChatActive && !lead.isHandedToSales

  if (!lead.isStaffChatActive) {
    await Lead.findByIdAndUpdate(leadId, { $set: { isStaffChatActive: true } })
  }

  if (wasAiActive) {
    await auditService.log({
      type: 'chat',
      action: AUDIT_ACTIONS.CHAT_STAFF_TAKEOVER,
      leadId,
      customerId: lead.customerId,
      performedBy: userId,
      metadata: { intervenedBy: role },
    })

    const status = formatChatStatus({ ...lead, isStaffChatActive: true })
    broadcastStaffChatActive(leadId, {
      ...status,
      intervenedBy: role,
      staffName: staffName || (role === 'admin' ? 'Admin' : 'Sales'),
    })
    await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'staff_takeover' })
  }

  return { activated: true, wasAiActive }
}

const isLeadChatEnded = async (leadId) => {
  const lead = await Lead.findById(leadId).select('isChatEnded').lean()
  return Boolean(lead?.isChatEnded)
}

const broadcastChatLifecycle = (leadId, status, event) => {
  if (!global.io) return

  const adminNS = global.io.of('/admin')
  const chatNS = global.io.of('/chat')
  const room = `lead:${leadId}`

  adminNS.to(room).emit('chat_status', status)

  if (event === 'ended') {
    adminNS.to(room).emit('chat_ended', status)
    chatNS.to(room).emit('chat_ended', status)
  } else if (event === 'reopened') {
    adminNS.to(room).emit('chat_reopened', status)
    chatNS.to(room).emit('chat_reopened', status)
  }
}

const endChat = async (leadId, userId) => {
  const lead = await Lead.findById(leadId)
  if (!lead) return { error: 'Lead not found', status: 404 }

  if (!lead.isChatEnded) {
    lead.isChatEnded = true
    lead.chatEndedAt = new Date()
    lead.chatEndedBy = userId
    await lead.save()

    await auditService.log({
      type: 'chat',
      action: AUDIT_ACTIONS.CHAT_ENDED,
      leadId: lead._id,
      customerId: lead.customerId,
      performedBy: userId,
    })
  }

  const status = formatChatStatus(lead)
  await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'chat_lifecycle' })
  broadcastChatLifecycle(leadId, status, 'ended')
  return { status }
}

/**
 * Staff explicitly takes over from Sam: no more AI replies; default mark lead hot.
 */
const takeoverFromAi = async (leadId, { userId, role, staffName, markHot = true }) => {
  const lead = await Lead.findById(leadId)
  if (!lead) return { error: 'Lead not found', status: 404 }
  if (lead.isChatEnded) return { error: 'Chat has ended', status: 400 }

  const takeover = await activateStaffChat(leadId, { userId, role, staffName })

  let temperatureResult = null
  if (markHot) {
    temperatureResult = await setLeadTemperatureManual(lead, 'hot', userId)
  }

  await leadListSocket.emitLeadListUpdated(leadId, {
    trigger: 'ai_takeover',
    includeScoreRow: Boolean(markHot),
  })

  const status = await getChatStatusByLeadId(leadId)
  return {
    status,
    wasAiActive: takeover.wasAiActive,
    temperature: temperatureResult?.temperature ?? lead.leadScoring?.temperature ?? null,
    temperatureManual: markHot ? true : Boolean(lead.leadScoring?.temperatureManual),
  }
}

const reopenChat = async (leadId, userId) => {
  const lead = await Lead.findById(leadId)
  if (!lead) return { error: 'Lead not found', status: 404 }

  if (lead.isChatEnded) {
    lead.isChatEnded = false
    lead.chatEndedAt = null
    lead.chatEndedBy = null
    await lead.save()

    await auditService.log({
      type: 'chat',
      action: AUDIT_ACTIONS.CHAT_REOPENED,
      leadId: lead._id,
      customerId: lead.customerId,
      performedBy: userId,
    })
  }

  const status = formatChatStatus(lead)
  await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'chat_lifecycle' })
  broadcastChatLifecycle(leadId, status, 'reopened')
  return { status }
}

module.exports = {
  buildLeadDetailChatControl,
  formatChatStatus,
  getChatStatusByLeadId,
  isLeadChatEnded,
  activateStaffChat,
  takeoverFromAi,
  endChat,
  reopenChat,
  broadcastChatLifecycle,
  broadcastStaffChatActive,
}
