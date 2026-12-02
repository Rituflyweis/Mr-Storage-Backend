const { getBusinessUnitLabel } = require('./businessUnit')
const { leadSourceFields } = require('./leadSource')

/**
 * FE may use either `jobId` or `projectId` — both are the lead's project id
 * (YYYYMMDD### like 20261202001, or legacy 2026001). Prefer API `jobId`/`projectId`;
 * never show local optimistic IDs (UNIQ-*).
 */
const resolveJobId = (leadOrJobId) => {
  if (leadOrJobId == null) return ''
  if (typeof leadOrJobId === 'string') return leadOrJobId
  return leadOrJobId.jobId || ''
}

const withProjectIdFields = (payload, jobIdSource) => {
  const jobId = resolveJobId(jobIdSource)
  return { ...payload, jobId, projectId: jobId }
}

const enrichLeadDocument = (lead) => {
  if (!lead || typeof lead !== 'object') return lead
  const plain = typeof lead.toObject === 'function' ? lead.toObject() : lead
  const jobId = plain.jobId || ''
  const businessUnit = plain.businessUnit || null
  return {
    ...plain,
    jobId,
    projectId: jobId,
    businessUnit,
    businessUnitLabel: getBusinessUnitLabel(businessUnit),
    ...leadSourceFields(plain.source),
  }
}

module.exports = {
  resolveJobId,
  withProjectIdFields,
  enrichLeadDocument,
}
