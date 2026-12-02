const mongoose = require('mongoose')
const Lead = require('../models/Lead')
const { resolveStoredJobId } = require('./leadProjectId')

const resolveLeadByProjectRef = async (projectRef) => {
  const ref = String(projectRef || '').trim()
  if (!ref) return null

  if (mongoose.Types.ObjectId.isValid(ref)) {
    const byId = await Lead.findById(ref)
    if (byId) return byId
  }

  return Lead.findOne({ jobId: resolveStoredJobId(ref) })
}

module.exports = {
  resolveLeadByProjectRef,
}
