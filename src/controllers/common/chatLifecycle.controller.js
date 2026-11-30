const chatLifecycle = require('../../services/chat/chatLifecycle.service')
const { success, notFound, forbidden, badRequest } = require('../../utils/apiResponse')
const asyncHandler = require('../../utils/asyncHandler')
const { assertStaffLeadAccess } = require('../../utils/staffLeadAccess')

exports.getChatStatus = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const access = await assertStaffLeadAccess(leadId, req.user)
  if (access.error) {
    return access.status === 404 ? notFound(res, access.error) : forbidden(res, access.error)
  }

  const status = await chatLifecycle.getChatStatusByLeadId(leadId)
  if (!status) return notFound(res, 'Lead not found')

  return success(res, status)
})

exports.endChat = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const access = await assertStaffLeadAccess(leadId, req.user)
  if (access.error) {
    return access.status === 404 ? notFound(res, access.error) : forbidden(res, access.error)
  }

  const result = await chatLifecycle.endChat(leadId, req.user._id)
  if (result.error) return notFound(res, result.error)

  return success(res, result.status, 'Chat ended')
})

exports.reopenChat = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const access = await assertStaffLeadAccess(leadId, req.user)
  if (access.error) {
    return access.status === 404 ? notFound(res, access.error) : forbidden(res, access.error)
  }

  const result = await chatLifecycle.reopenChat(leadId, req.user._id)
  if (result.error) return notFound(res, result.error)

  return success(res, result.status, 'Chat reopened')
})

exports.takeoverFromAi = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const markHot = req.body?.markHot !== false

  const access = await assertStaffLeadAccess(leadId, req.user)
  if (access.error) {
    return access.status === 404 ? notFound(res, access.error) : forbidden(res, access.error)
  }

  const staffName = req.user?.firstName
    ? `${req.user.firstName}${req.user.lastName ? ` ${req.user.lastName}` : ''}`.trim()
    : req.user?.role === 'admin'
      ? 'Admin'
      : 'Sales'

  const result = await chatLifecycle.takeoverFromAi(leadId, {
    userId: req.user._id,
    role: req.user.role,
    staffName,
    markHot,
  })

  if (result.error) {
    return result.status === 404 ? notFound(res, result.error) : badRequest(res, result.error)
  }

  return success(res, result, 'AI takeover active — staff owns this thread')
})
