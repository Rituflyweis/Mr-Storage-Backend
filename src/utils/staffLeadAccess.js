const Lead = require('../models/Lead')

const assertStaffLeadAccess = async (leadId, user) => {
  if (user.role === 'admin') return { ok: true }

  const lead = await Lead.findById(leadId).select('assignedSales customerId').lean()
  if (!lead) return { error: 'Lead not found', status: 404 }
  if (String(lead.assignedSales) !== String(user._id)) {
    return { error: 'Access denied', status: 403 }
  }
  return { ok: true, lead }
}

module.exports = { assertStaffLeadAccess }