const Message = require('../../models/Message')
const Lead = require('../../models/Lead')
const Customer = require('../../models/Customer')
const chatLifecycle = require('../chat/chatLifecycle.service')
const staffPresence = require('./staffPresence.service')
const messenger = require('../facebook/messenger.service')
const { enrichMessageForClient } = require('../../utils/messageContent.util')

const assertStaffCanAccessLead = async (socket, lead) => {
  const isSales = socket.user.role === 'sales'
  if (isSales && String(lead.assignedSales) !== String(socket.user._id)) {
    socket.emit('error', { message: 'This lead is not assigned to you' })
    return false
  }
  return true
}

const messengerPsidForLead = async (leadId) => {
  const lead = await Lead.findById(leadId).select('customerId').lean()
  if (!lead?.customerId) return null
  const customer = await Customer.findById(lead.customerId).select('facebookPsid').lean()
  const psid = String(customer?.facebookPsid || '').trim()
  return psid || null
}

const adminHandler = (socket, adminNS) => {

  socket.on('join_lead_chat', async ({ leadId }) => {
    if (!leadId) return
    socket.join(`lead:${leadId}`)
    socket.data.activeLead = leadId
    staffPresence.registerJoin(socket, leadId)

    const status = await chatLifecycle.getChatStatusByLeadId(leadId)
    if (status) socket.emit('chat_status', status)
  })

  socket.on('leave_lead_chat', ({ leadId }) => {
    if (!leadId) return
    socket.leave(`lead:${leadId}`)
    staffPresence.registerLeave(socket, leadId)
  })

  socket.on('end_lead_chat', async ({ leadId }) => {
    if (!leadId) return

    try {
      const lead = await Lead.findById(leadId).lean()
      if (!lead) return
      if (!(await assertStaffCanAccessLead(socket, lead))) return

      await chatLifecycle.endChat(leadId, socket.user._id)
    } catch (err) {
      console.error('[AdminHandler] end_lead_chat error:', err.message)
      socket.emit('error', { message: 'Failed to end chat' })
    }
  })

  socket.on('reopen_lead_chat', async ({ leadId }) => {
    if (!leadId) return

    try {
      const lead = await Lead.findById(leadId).lean()
      if (!lead) return
      if (!(await assertStaffCanAccessLead(socket, lead))) return

      await chatLifecycle.reopenChat(leadId, socket.user._id)
    } catch (err) {
      console.error('[AdminHandler] reopen_lead_chat error:', err.message)
      socket.emit('error', { message: 'Failed to reopen chat' })
    }
  })

  socket.on('sales_message', async ({ leadId, content }) => {
    if (!leadId || !content?.trim()) return

    try {
      const lead = await Lead.findById(leadId).lean()
      if (!lead) return
      if (!(await assertStaffCanAccessLead(socket, lead))) return

      if (lead.isChatEnded) {
        socket.emit('error', { message: 'Chat has ended' })
        return
      }

      const senderType = socket.user.role === 'admin' ? 'admin' : 'sales'
      const customer = await Customer.findById(lead.customerId).select('facebookPsid').lean()
      const isMessenger = Boolean(customer?.facebookPsid)

      const msg = await Message.create({
        leadId,
        customerId: lead.customerId,
        senderType,
        senderId: socket.user._id,
        senderName: socket.user.name,
        content: content.trim(),
        isRead: false,
        ...(isMessenger ? { origin: 'messenger' } : {}),
      })

      const payload = enrichMessageForClient({
        _id: msg._id,
        senderType,
        senderId: socket.user._id,
        senderName: socket.user.name,
        content: msg.content,
        attachments: msg.attachments,
        createdAt: msg.createdAt,
        leadId,
        origin: msg.origin,
        source: isMessenger ? 'facebook' : 'website',
        sourceLabel: isMessenger ? 'Facebook' : 'Website',
      })

      if (isMessenger) {
        try {
          await messenger.sendTypingOff(customer.facebookPsid).catch(() => {})
          await messenger.sendText(customer.facebookPsid, msg.content)
        } catch (err) {
          console.error('[AdminHandler] messenger reply failed:', err.message)
          socket.emit('error', { message: 'Saved in the CRM, but Facebook did not accept the reply' })
        }
      }

      if (global.io) {
        global.io.of('/chat').to(`lead:${leadId}`).emit('new_message', payload)
      }

      adminNS.to(`lead:${leadId}`).emit('new_message', payload)

      // First staff message cuts off AI; admin can manage manually without assigning sales.
      await chatLifecycle.activateStaffChat(leadId, {
        userId: socket.user._id,
        role: senderType,
        staffName: socket.user.name,
      })

    } catch (err) {
      console.error('[AdminHandler] sales_message error:', err.message)
    }
  })

  socket.on('mark_messages_read', async ({ leadId }) => {
    if (!leadId) return
    try {
      await Message.updateMany(
        { leadId, isRead: false, senderType: 'customer' },
        { $set: { isRead: true } }
      )
    } catch (err) {
      console.error('[AdminHandler] mark_messages_read error:', err.message)
    }
  })

  socket.on('sales_typing_start', async ({ leadId }) => {
    if (!leadId) return
    if (await chatLifecycle.isLeadChatEnded(leadId)) return
    try {
      const lead = await Lead.findById(leadId).lean()
      if (!lead || !(await assertStaffCanAccessLead(socket, lead))) return
      const psid = await messengerPsidForLead(leadId)
      if (psid) await messenger.sendTypingOn(psid)
    } catch (err) {
      console.warn('[AdminHandler] messenger typing_on:', err.message)
    }
    if (global.io) {
      global.io.of('/chat').to(`lead:${leadId}`).emit('sales_typing', { isTyping: true, name: socket.user.name })
    }
  })

  socket.on('sales_typing_stop', async ({ leadId }) => {
    if (!leadId) return
    if (await chatLifecycle.isLeadChatEnded(leadId)) return
    try {
      const psid = await messengerPsidForLead(leadId)
      if (psid) await messenger.sendTypingOff(psid)
    } catch (err) {
      console.warn('[AdminHandler] messenger typing_off:', err.message)
    }
    if (global.io) {
      global.io.of('/chat').to(`lead:${leadId}`).emit('sales_typing', { isTyping: false })
    }
  })

  socket.on('join_user_room', () => {
  const userId = String(socket.user._id)
  socket.join(`user:${userId}`)
  console.log(`User ${userId} joined their room`)
})
}

module.exports = adminHandler
