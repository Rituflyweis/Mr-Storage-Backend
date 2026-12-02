const { getBusinessUnitLabel } = require('./businessUnit')
const { leadSourceFields } = require('./leadSource')
const { formatJobIdForDisplay, compactJobIdFromDisplay } = require('./generateJobId')

/**
 * FE may use either `jobId` or `projectId` — both are the lead's project id
 * API returns **display** format in `jobId`/`projectId` (e.g. 2026/12/02-001); compact value in `jobIdCanonical`.
 * never show local optimistic IDs (UNIQ-*).
 */
const resolveJobId = (leadOrJobId) => {
  if (leadOrJobId == null) return ''
  if (typeof leadOrJobId === 'string') return leadOrJobId
  return leadOrJobId.jobId || ''
}

const withProjectIdFields = (payload, jobIdSource) => {
  const jobIdCanonical = resolveJobId(jobIdSource)
  const jobId = formatJobIdForDisplay(jobIdCanonical)
  return { ...payload, jobId, projectId: jobId, jobIdCanonical }
}

const enrichLeadDocument = (lead) => {
  if (!lead || typeof lead !== 'object') return lead
  const plain = typeof lead.toObject === 'function' ? lead.toObject() : lead
  const jobIdCanonical = plain.jobId || ''
  const jobId = formatJobIdForDisplay(jobIdCanonical)
  const businessUnit = plain.businessUnit || null
  return {
    ...plain,
    jobId,
    projectId: jobId,
    jobIdCanonical,
    businessUnit,
    businessUnitLabel: getBusinessUnitLabel(businessUnit),
    ...leadSourceFields(plain.source),
  }
}

/** DB lookup: accept compact id or slash display from UI. */
const resolveStoredJobId = (value) => compactJobIdFromDisplay(resolveJobId(value))

module.exports = {
  resolveJobId,
  resolveStoredJobId,
  withProjectIdFields,
  enrichLeadDocument,
  formatJobIdForDisplay,
}
