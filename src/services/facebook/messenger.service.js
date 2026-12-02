const crypto = require('crypto')
const env = require('../../config/env')
const { CLOSED_STAGES, AUDIT_ACTIONS } = require('../../config/constants')
const Customer = require('../../models/Customer')
const Lead = require('../../models/Lead')
const Message = require('../../models/Message')
const chatService = require('../ai/chat.service')
const scoringService = require('../ai/scoring.service')
const auditService = require('../audit.service')
const leadListSocket = require('../leadListSocket.service')
const customerPresence = require('../socket/customerPresence.service')
const generateCustomerId = require('../../utils/generateCustomerId')
const {
  customerNeedsMessengerContact,
  shouldCollectMessengerContact,
  messengerMissingContactFields,
  looksLikeEmail,
  isGreetingStoredName,
  extractEmailFromText,
  messageVolunteersContact,
} = require('../../utils/inboundContact.util')
const { digitsOnly } = require('../../utils/normalizePhone')
const messengerContactFlow = require('./messengerContactFlow.service')
const { ingestMessengerAttachments } = require('./messengerAttachment.service')
const { enrichMessageForClient, formatMessageForAiHistory } = require('../../utils/messageContent.util')
const { syncLeadBuildings } = require('../leadBuilding.service')
const {
  isRequirementsGatheredFromChat,
  isReadyForSalesHandoff,
  canAdvanceLifecycle,
} = require('../ai/requirementsChecklist.service')
const {
  handleQuoteReady,
  buildFallbackQuoteData,
  advanceLifecycleIfNeeded,
  syncLeadProjectFieldsFromScore,
  syncPlannedStartFromMessages,
} = require('../leadQuoteReady.service')

const hasMeaningfulContactUpdate = (contactUpdate) => {
  if (!contactUpdate) return false
  if (looksLikeEmail(contactUpdate.email)) return true
  if (digitsOnly(contactUpdate.phone).length === 10) return true
  const first = String(contactUpdate.firstName || '').trim()
  if (first && !isGreetingStoredName(first)) return true
  return false
}

/** Off until Meta grants Business Asset User Profile Access — no Graph profile calls when false. */
const MESSENGER_GRAPH_PROFILE_LOOKUP =
  String(process.env.MESSENGER_GRAPH_PROFILE_LOOKUP || '').toLowerCase() === 'true'
const MESSENGER_PLACEHOLDER_FIRST_NAME = 'Facebook'

const isConfigured = () =>
  Boolean(env.FACEBOOK_PAGE_ACCESS_TOKEN && env.FACEBOOK_VERIFY_TOKEN)

const signaturesMatch = (rawBody, header) => {
  const secret = env.FACEBOOK_APP_SECRET
  if (!secret) return false
  const received = String(header || '')
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`
  const a = Buffer.from(received)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

const graphUrl = (path) =>
  `https://graph.facebook.com/${env.FACEBOOK_GRAPH_VERSION || 'v21.0'}${path}`

const splitForMessenger = (text) => {
  const chunks = []
  let rest = String(text || '').trim()
  while (rest.length > 2000) {
    let cut = rest.lastIndexOf('\n', 2000)
    if (cut < 800) cut = rest.lastIndexOf(' ', 2000)
    if (cut < 800) cut = 2000
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks
}

const TYPING_PULSE_MS = 18_000

const sendSenderAction = async (psid, senderAction) => {
  const token = env.FACEBOOK_PAGE_ACCESS_TOKEN
  if (!token || !psid) return
  const action = String(senderAction || '').trim()
  if (!action) return
  const response = await fetch(graphUrl('/me/messages'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      recipient: { id: psid },
      sender_action: action,
    }),
  })
  if (!response.ok) {
    const body = await response.text()
    throw new Error(`Messenger sender_action failed (${response.status}): ${body.slice(0, 300)}`)
  }
}

const sendTypingOn = async (psid) => sendSenderAction(psid, 'typing_on')
const sendTypingOff = async (psid) => sendSenderAction(psid, 'typing_off')

/** Meta typing bubbles expire after ~20s — pulse while async work (e.g. Claude) runs. */
const withMessengerTyping = async (psid, work) => {
  if (!psid || !env.FACEBOOK_PAGE_ACCESS_TOKEN) return work()
  let interval = null
  const pulse = () => sendTypingOn(psid).catch((err) => {
    console.warn('[Messenger] typing_on:', err.message)
  })
  try {
    await pulse()
    interval = setInterval(pulse, TYPING_PULSE_MS)
    return await work()
  } finally {
    if (interval) clearInterval(interval)
    await sendTypingOff(psid).catch(() => {})
  }
}

const sendText = async (psid, text) => {
  const token = env.FACEBOOK_PAGE_ACCESS_TOKEN
  if (!token) throw new Error('FACEBOOK_PAGE_ACCESS_TOKEN is not set')
  for (const chunk of splitForMessenger(text)) {
    const response = await fetch(graphUrl('/me/messages'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipient: { id: psid },
        messaging_type: 'RESPONSE',
        message: { text: chunk },
      }),
    })
    if (!response.ok) {
      const body = await response.text()
      throw new Error(`Messenger send failed (${response.status}): ${body.slice(0, 300)}`)
    }
  }
}

const MESSENGER_CHAT_SENDER_LABEL = 'Customer'

const splitDisplayName = (full) => {
  const s = String(full || '').trim()
  if (!s) return { firstName: '', lastName: '' }
  const parts = s.split(/\s+/).filter(Boolean)
  if (parts.length === 1) return { firstName: parts[0], lastName: '' }
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') }
}

const normalizeProfilePayload = (json) => {
  if (!json || typeof json !== 'object') return null
  let firstName = String(json.first_name || '').trim()
  let lastName = String(json.last_name || '').trim()
  if (!firstName && json.name) {
    const split = splitDisplayName(json.name)
    firstName = split.firstName
    lastName = lastName || split.lastName
  }
  if (!firstName && json.from?.name) {
    const split = splitDisplayName(json.from.name)
    firstName = split.firstName
    lastName = lastName || split.lastName
  }
  if (!firstName || isPlaceholderContactName(firstName)) return null
  return { firstName, lastName, profilePic: json.profile_pic || null }
}

const logGraphProfileFailure = (label, status, bodyText) => {
  let hint = ''
  try {
    const err = JSON.parse(bodyText)?.error
    if (err?.code === 100 && Number(err?.error_subcode) === 33) {
      hint =
        ' Enable Advanced Access for pages_messaging and Business Asset User Profile Access (+ business verification). See docs/meta-messenger-user-profile-access.md'
    }
  } catch {
    /* ignore */
  }
  console.warn(`[Messenger] ${label}:`, status, String(bodyText || '').slice(0, 280), hint)
}

const graphGet = async (path, fields) => {
  const token = env.FACEBOOK_PAGE_ACCESS_TOKEN
  if (!token) return null
  const url = `${graphUrl(path)}?fields=${encodeURIComponent(fields)}`
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  const bodyText = await response.text()
  if (!response.ok) {
    return { ok: false, status: response.status, bodyText }
  }
  try {
    return { ok: true, data: JSON.parse(bodyText) }
  } catch {
    return { ok: false, status: response.status, bodyText }
  }
}

const fetchProfileByPsid = async (psid) => {
  if (!MESSENGER_GRAPH_PROFILE_LOOKUP) return null
  if (!psid) return null
  try {
    const result = await graphGet(`/${encodeURIComponent(psid)}`, 'first_name,last_name,name,profile_pic')
    if (!result?.ok) {
      logGraphProfileFailure('profile lookup (PSID)', result?.status, result?.bodyText)
      return null
    }
    return normalizeProfilePayload(result.data)
  } catch (err) {
    console.warn('[Messenger] profile lookup (PSID) failed:', err.message)
    return null
  }
}

/** Message node sometimes exposes from.name when PSID profile is blocked (same App Review). */
const fetchProfileByMessageMid = async (mid) => {
  if (!MESSENGER_GRAPH_PROFILE_LOOKUP) return null
  if (!mid) return null
  try {
    const result = await graphGet(`/${encodeURIComponent(mid)}`, 'from{id,name}')
    if (!result?.ok) {
      logGraphProfileFailure('profile lookup (message)', result?.status, result?.bodyText)
      return null
    }
    return normalizeProfilePayload(result.data)
  } catch (err) {
    console.warn('[Messenger] profile lookup (message) failed:', err.message)
    return null
  }
}

const resolveMessengerSenderProfile = async (psid, messageMid = '') => {
  const fromPsid = await fetchProfileByPsid(psid)
  if (fromPsid) return fromPsid
  return fetchProfileByMessageMid(messageMid)
}

/** Retry Graph name when CRM still has a placeholder name (works after App Review). */
const refreshMessengerProfileName = async (customer, psid, messageMid = '') => {
  if (!customer || !psid) return customer
  if (!MESSENGER_GRAPH_PROFILE_LOOKUP) {
    if (!String(customer.firstName || '').trim()) {
      customer.firstName = MESSENGER_PLACEHOLDER_FIRST_NAME
      await customer.save()
    }
    return customer
  }
  if (!isPlaceholderContactName(customer.firstName)) {
    return customer
  }
  const profile = await resolveMessengerSenderProfile(psid, messageMid)
  if (!profile?.firstName) return customer

  customer.firstName = profile.firstName
  if (profile.lastName) customer.lastName = profile.lastName
  await customer.save()
  return customer
}

const ensureCustomerAndLead = async (psid) => {
  let customer = await Customer.findOne({ facebookPsid: psid })
  let createdCustomer = false
  if (!customer) {
    const profile = MESSENGER_GRAPH_PROFILE_LOOKUP ? await fetchProfileByPsid(psid) : null
    const customerId = await generateCustomerId()
    customer = await Customer.create({
      customerId,
      firstName: profile?.firstName || MESSENGER_PLACEHOLDER_FIRST_NAME,
      lastName: profile?.lastName || '',
      source: 'messenger',
      facebookPsid: psid,
    })
    createdCustomer = true
  }

  let lead = await Lead.findOne({
    customerId: customer._id,
    lifecycleStatus: { $nin: CLOSED_STAGES },
  }).sort({ createdAt: -1 })

  if (!lead) {
    lead = await Lead.create({
      customerId: customer._id,
      source: 'messenger',
      lifecycleStatus: 'initial_contact',
      lifecycleHistory: [{ stage: 'initial_contact', changedAt: new Date(), changedBy: null }],
    })
    await auditService.log({
      type: 'lead',
      action: AUDIT_ACTIONS.LEAD_CREATED,
      leadId: lead._id,
      customerId: customer._id,
      performedBy: null,
      metadata: { source: 'messenger', facebookPsid: psid },
    })
    await leadListSocket.emitLeadListCreated(lead._id, { trigger: 'messenger' }).catch(() => {})
    await syncLeadBuildings(lead, { createdBy: null }).catch((err) => {
      console.warn('[Messenger] building sync skipped:', err.message)
    })
    const { notifyAdminsOfNewLead } = require('../../utils/leadCreatedNotify.util')
    await notifyAdminsOfNewLead(lead, {
      customerId: customer._id,
      inbound: true,
      source: 'messenger',
    }).catch(() => {})
  }

  return { customer, lead, createdCustomer }
}

const saveMessage = async ({ lead, customer, senderType, content, facebookMid, attachments = [] }) => {
  const message = await Message.create({
    leadId: lead._id,
    customerId: customer._id,
    senderType,
    content,
    origin: 'messenger',
    attachments: Array.isArray(attachments) ? attachments : [],
    ...(facebookMid ? { facebookMid } : {}),
    senderName:
      senderType === 'customer'
        ? String(customer.firstName || '').trim() || MESSENGER_CHAT_SENDER_LABEL
        : 'Sam',
  })
  if (global.io) {
    const payload = enrichMessageForClient({
      _id: message._id,
      senderType,
      content,
      attachments: message.attachments,
      createdAt: message.createdAt,
      leadId: lead._id,
      origin: 'messenger',
      source: 'facebook',
      sourceLabel: 'Facebook',
    })
    global.io.of('/admin').to(`lead:${lead._id}`).emit('new_message', payload)
    global.io.of('/admin').to('admin_room').emit('new_customer_message', {
      leadId: lead._id,
      message: payload,
    })
  }
  return message
}

const parseIncomingMessengerMessage = (event) => {
  if (event?.message?.is_echo) return { text: '', rawAttachments: [] }
  const text = String(event?.message?.text || event?.postback?.title || '').trim()
  const rawAttachments = Array.isArray(event?.message?.attachments) ? event.message.attachments : []
  return { text, rawAttachments }
}

const customerMessageContent = (text, attachments) => {
  const body = String(text || '').trim()
  if (body) return body
  if (attachments?.length) return '[Sent an attachment]'
  return ''
}

const handleIncoming = async (event) => {
  const psid = String(event?.sender?.id || '').trim()
  const { text, rawAttachments } = parseIncomingMessengerMessage(event)
  const attachments = await ingestMessengerAttachments(rawAttachments)
  const content = customerMessageContent(text, attachments)
  const mid = String(event?.message?.mid || '')
  if (!psid || !content) return
  if (env.FACEBOOK_PAGE_ID && String(event?.recipient?.id || '') !== env.FACEBOOK_PAGE_ID) return
  if (mid) {
    const duplicate = await Message.findOne({ facebookMid: mid }).select('_id').lean()
    if (duplicate) return
  }

  let { customer, lead } = await ensureCustomerAndLead(psid)
  customer = await Customer.findById(customer._id)
  customer = await refreshMessengerProfileName(customer, psid, mid)
  await customerPresence.markMessengerActive(customer._id, lead._id).catch((err) => {
    console.warn('[Messenger] presence:', err.message)
  })
  await saveMessage({
    lead,
    customer,
    senderType: 'customer',
    content,
    attachments,
    facebookMid: mid || null,
  })

  const pendingConfirm = await messengerContactFlow.handlePendingConfirmation(customer, text || content)
  let pendingAck = null
  if (pendingConfirm.handled) {
    if (pendingConfirm.customer) customer = pendingConfirm.customer
    if (pendingConfirm.continueSam) {
      pendingAck = pendingConfirm.reply
      customer = (await Customer.findById(customer._id)) || customer
    } else {
      await saveMessage({ lead, customer, senderType: 'ai', content: pendingConfirm.reply })
      await withMessengerTyping(psid, async () => {
        await sendText(psid, pendingConfirm.reply)
      })
      return
    }
  }

  if (lead.isChatEnded) return
  if (lead.isHandedToSales || lead.isStaffChatActive) return

  const history = await Message.find({ leadId: lead._id })
    .sort({ createdAt: 1 })
    .select('senderType content createdAt attachments')
    .lean()
    .then((rows) =>
      rows.map((row) => ({
        ...row,
        content: formatMessageForAiHistory(row),
      })),
    )

  let visible = ''
  let quoteReadyData
  let chatMeta
  let aiSent = false
  const leadSnapshot = await Lead.findById(lead._id)
    .select('leadScoring lifecycleStatus')
    .lean()
  const contactIncomplete = customerNeedsMessengerContact(customer)
  const collectContactNow = shouldCollectMessengerContact(leadSnapshot || lead, customer)
  const messengerProjectFirst = contactIncomplete && !collectContactNow
  const needsContact = collectContactNow
  await withMessengerTyping(psid, async () => {
    const out = await chatService.chat(history, {
      customer,
      currentConversationSummary: lead.aiContextSummary || '',
      messengerMode: true,
      needsContactDetails: needsContact,
      messengerProjectFirst,
      projectLead: lead,
    })
    const skipContactApply = Boolean(pendingAck)
    const shouldApplyContact =
      !skipContactApply &&
      (needsContact ||
        hasMeaningfulContactUpdate(out.contactUpdate) ||
        (contactIncomplete && messageVolunteersContact(text || content)))
    if (shouldApplyContact) {
      const applied = await messengerContactFlow.applyMessengerContactFromTurn(
        customer._id,
        out.contactUpdate,
        text || content,
      )
      if (applied.customer) customer = applied.customer
      if (applied.confirmReply) {
        quoteReadyData = null
        chatMeta = { requirementsGathered: false, isQuoteReady: false }
        const samText = String(out.text || '').trim()
        visible = samText ? `${samText}\n\n${applied.confirmReply}` : applied.confirmReply
        const fresh = await Lead.findById(lead._id).select('isStaffChatActive isHandedToSales').lean()
        if (fresh?.isStaffChatActive || fresh?.isHandedToSales) return
        await saveMessage({ lead, customer, senderType: 'ai', content: visible })
        await sendText(psid, visible)
        aiSent = true
        return
      }
    }
    quoteReadyData = out.quoteReadyData
    chatMeta = out.chatMeta
    if (contactIncomplete) {
      chatMeta = { ...chatMeta, isQuoteReady: false }
      quoteReadyData = null
    }
    const missing = messengerMissingContactFields(customer)
    const fallbackByField = {
      name: 'Thanks for messaging Steel Building Depot. What is your full name?',
      email: 'Thanks! What is the best email to reach you?',
      phone: 'What is the best 10-digit phone number to reach you?',
    }
    const projectFallback = 'Could you tell me a bit more about the building you have in mind?'
    visible =
      String(out.text || '').trim() ||
      (collectContactNow ? fallbackByField[missing[0]] : projectFallback) ||
      projectFallback

    const fresh = await Lead.findById(lead._id).select('isStaffChatActive isHandedToSales').lean()
    if (fresh?.isStaffChatActive || fresh?.isHandedToSales) return

    if (pendingAck) {
      visible = visible ? `${pendingAck}\n\n${visible}` : pendingAck
    }
    await saveMessage({ lead, customer, senderType: 'ai', content: visible })
    await sendText(psid, visible)
    aiSent = true
  })
  if (!aiSent) return

  const messagesAfterAi = await Message.find({ leadId: lead._id })
    .sort({ createdAt: 1 })
    .select('senderType content createdAt')
    .lean()
  const refreshedCustomer = await Customer.findById(customer._id)
    .select('firstName lastName email phone')
    .lean()
  const scored = await scoringService.updateLeadScore(
    lead._id,
    messagesAfterAi,
    refreshedCustomer?.firstName || customer.firstName || '',
  )
  const scoreData = scored?.scoreData
  if (scoreData) {
    await syncLeadProjectFieldsFromScore(lead._id, scoreData)
    await syncPlannedStartFromMessages(lead._id, messagesAfterAi)
    if (canAdvanceLifecycle(messagesAfterAi) && isRequirementsGatheredFromChat(chatMeta, scoreData)) {
      await advanceLifecycleIfNeeded(lead._id, 'requirements_gathered')
    }
    if (
      !customerNeedsMessengerContact(refreshedCustomer || customer) &&
      isReadyForSalesHandoff(chatMeta, visible, quoteReadyData, scoreData)
    ) {
      const quoteData = quoteReadyData || buildFallbackQuoteData(scored.lead || lead, scoreData, messagesAfterAi)
      await handleQuoteReady(lead._id, customer._id, quoteData, { messages: messagesAfterAi, scoreData })
    }
  }
  chatService.refreshContextSummary(lead._id).catch((err) => {
    console.error('[Messenger] summary:', err.message)
  })
}

const handleWebhookBody = async (body) => {
  const entries = Array.isArray(body?.entry) ? body.entry : []
  for (const entry of entries) {
    const events = Array.isArray(entry?.messaging) ? entry.messaging : []
    for (const event of events) {
      try {
        await handleIncoming(event)
      } catch (err) {
        console.error('[Messenger] event failed:', err.message)
      }
    }
  }
}

module.exports = {
  isConfigured,
  signaturesMatch,
  handleWebhookBody,
  sendText,
  sendTypingOn,
  sendTypingOff,
  withMessengerTyping,
  resolveMessengerSenderProfile,
  fetchProfileByPsid,
}
