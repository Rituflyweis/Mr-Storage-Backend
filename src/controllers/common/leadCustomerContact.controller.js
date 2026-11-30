const Lead = require('../../models/Lead')
const Customer = require('../../models/Customer')
const auditService = require('../../services/audit.service')
const leadListSocket = require('../../services/leadListSocket.service')
const { AUDIT_ACTIONS } = require('../../config/constants')
const { success, notFound, forbidden, badRequest } = require('../../utils/apiResponse')
const asyncHandler = require('../../utils/asyncHandler')
const { assertStaffLeadAccess } = require('../../utils/staffLeadAccess')

exports.updateLeadCustomerName = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const { firstName, lastName } = req.body

  if (firstName === undefined && lastName === undefined) {
    return badRequest(res, 'At least one of firstName or lastName is required')
  }

  const access = await assertStaffLeadAccess(leadId, req.user)
  if (access.error) {
    return access.status === 404 ? notFound(res, access.error) : forbidden(res, access.error)
  }

  const lead = await Lead.findById(leadId).select('customerId').lean()
  if (!lead) return notFound(res, 'Lead not found')

  const customer = await Customer.findById(lead.customerId)
  if (!customer) return notFound(res, 'Customer not found')

  if (firstName !== undefined) {
    const trimmed = String(firstName).trim()
    if (!trimmed) return badRequest(res, 'firstName cannot be empty')
    customer.firstName = trimmed
  }
  if (lastName !== undefined) {
    customer.lastName = String(lastName).trim()
  }

  await customer.save()

  await auditService.log({
    type: 'lead',
    action: AUDIT_ACTIONS.CUSTOMER_UPDATED,
    leadId,
    customerId: customer._id,
    performedBy: req.user._id,
    metadata: {
      firstName: customer.firstName,
      lastName: customer.lastName,
      source: 'lead_customer_name',
    },
  })

  await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'customer_name' })

  return success(res, {
    leadId,
    customer: customer.toJSON(),
  })
})