const Lead = require('../../models/Lead')
const Customer = require('../../models/Customer')
const Message = require('../../models/Message')
const Quotation = require('../../models/Quotation')
const Invoice = require('../../models/Invoice')
const PaymentSchedule = require('../../models/PaymentSchedule')
const AuditLog = require('../../models/AuditLog')
const User = require('../../models/User')
const Building = require('../../models/Building')
const POOrder = require('../../models/POOrder')
const ProjectBudget = require('../../models/ProjectBudget')
const FollowUp = require('../../models/FollowUp')
const auditService = require('../../services/audit.service')
const { syncLeadBuildings } = require('../../services/leadBuilding.service')
const generateCustomerId = require('../../utils/generateCustomerId')
const { success, created, notFound, badRequest, forbidden } = require('../../utils/apiResponse')
const asyncHandler = require('../../utils/asyncHandler')
const { buildDateFilter } = require('../../utils/dateRange')
const { withMessageSource } = require('../../utils/messageSource')
const { setLeadLifecycleStage } = require('../../utils/leadLifecycle.util')
const {
  buildPlantProjectLifecycle,
  completePlantLifecycleStep,
} = require('../../utils/projectLifecycleSteps.util')
const ProjectStepDetail = require('../../models/ProjectStepDetail')
const {
  AUDIT_ACTIONS,
  LIFECYCLE_STAGES,
  LEAD_TEMPERATURES,
  PLANT_LIFECYCLE_STAGES,
} = require('../../config/constants')
const {
  escapeRegex,
  normalizeProjectName,
  toNumberOrNull,
  buildLeadCreatePayload,
  applyLeadUpdateFromBody,
} = require('../../utils/leadPayload')
const {
  applyCustomerContactUpdate,
  applyCustomerNameUpdate,
  saveManualContactOnCustomer,
} = require('../../utils/customerContactUpdate')
const { startOfDay, endOfDay } = require('date-fns')
const {
  buildAdminLeadFilter,
  buildAdminLeadsByScoreFilter,
  mapLeadByScoreRow,
  leadListScoreFilterMeta,
} = require('../../utils/leadQueryFilter')
const { setLeadTemperatureManual } = require('../../utils/leadTemperature')
const { formatLeadNotes, appendLeadNote, updateLeadNote, deleteLeadNote } = require('../../services/leadNotes.service')
const { exportLeadsToExcelAndS3 } = require('../../services/leadExport.service')
const { enrichLeadDocument, withProjectIdFields } = require('../../utils/leadProjectId')
const { leadSourceFields } = require('../../utils/leadSource')
const { buildLeadDetailChatControl } = require('../../services/chat/chatLifecycle.service')
const leadAds = require('../../services/facebook/leadAds.service')
const { notifyStaffUser } = require('../../utils/staffRequestNotifications.util')
const {
  normalizeBusinessUnit,
  businessUnitFields,
  applyBusinessUnitFilter,
} = require('../../utils/businessUnit')
const leadListSocket = require('../../services/leadListSocket.service')
const { buildArchivedLeadListFilter } = require('../../utils/leadArchive')
const {
  normalizeCustomLines,
  computeStoredTotalBudget,
  resolveTotalBudget,
  buildBudgetPlanningCards,
  BUDGET_PRESET_KEY_TO_FIELD,
} = require('../../utils/budgetVsActual.util')

const formatLeadBudgetPayload = (budgetDoc, lead) => {
  const b = budgetDoc?.toObject ? budgetDoc.toObject() : budgetDoc
  const total = resolveTotalBudget(b)
  return {
    ...b,
    totalBudget: total,
    customLines: b.customLines || [],
    expectedProfit: (lead.quoteValue || 0) - total,
    planningCards: buildBudgetPlanningCards(b),
  }
}

const {
  syncCustomBudgetLinesWithCategories,
  ensureDefaultPresetExpenseCategories,
} = require('../../services/budgetExpenseCategorySync.service')

const saveProjectBudgetForLead = async ({ leadId, lead, userId, patch }) => {
  const existing = await ProjectBudget.findOne({ leadId }).lean()

  await ensureDefaultPresetExpenseCategories(userId).catch((err) => {
    console.warn('[budget] ensureDefaultPresetExpenseCategories:', err.message)
  })

  const rawCustomLines =
    patch.customLines === undefined
      ? existing?.customLines || []
      : patch.customLines
  const customLines = await syncCustomBudgetLinesWithCategories(
    normalizeCustomLines(rawCustomLines),
    userId
  )

  const payload = {
    materialBudget: patch.materialBudget ?? existing?.materialBudget ?? 0,
    logisticBudget: patch.logisticBudget ?? existing?.logisticBudget ?? 0,
    productionBudget: patch.productionBudget ?? existing?.productionBudget ?? 0,
    shipperBudget: patch.shipperBudget ?? existing?.shipperBudget ?? 0,
    otherCost: patch.otherCost ?? existing?.otherCost ?? 0,
    customLines,
  }
  const totalBudget = computeStoredTotalBudget(payload)
  const budget = await ProjectBudget.findOneAndUpdate(
    { leadId },
    {
      leadId,
      ...payload,
      totalBudget,
      createdBy: userId,
    },
    { upsert: true, new: true }
  )

  await auditService.log({
    type: 'lead',
    action: AUDIT_ACTIONS.BUDGET_SET,
    leadId,
    customerId: lead.customerId,
    performedBy: userId,
    metadata: { totalBudget },
  })
  await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'budget' })
  return formatLeadBudgetPayload(budget, lead)
}

exports.getLeadStats = asyncHandler(async (req, res) => {
  const dateFilter = buildDateFilter(req.query)
  const activeFilter = { isDeleted: { $ne: true }, isArchived: { $ne: true }, ...dateFilter }

  const [total, assigned, unassigned, unread] = await Promise.all([
    Lead.countDocuments(activeFilter),
    Lead.countDocuments({ ...activeFilter, assignedSales: { $ne: null } }),
    Lead.countDocuments({ ...activeFilter, assignedSales: null }),
    Message.countDocuments({ isRead: false, senderType: 'customer' }),
  ])

  return success(res, { total, assigned, unassigned, unreadMessages: unread })
})

exports.getLeadsByScore = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20 } = req.query
  const { filter, error } = await buildAdminLeadsByScoreFilter(req.query)
  if (error) return badRequest(res, error)

  const parsedPage = Math.max(parseInt(page, 10) || 1, 1)
  const parsedLimit = Math.max(parseInt(limit, 10) || 20, 1)
  const skip = (parsedPage - 1) * parsedLimit

  const [leads, total] = await Promise.all([
    Lead.find(filter)
      .populate({ path: 'customerId', select: 'firstName email customerId' })
      .select('_id jobId projectName businessUnit location lifecycleStatus lifecycleHistory quoteValue leadScoring updatedAt source')
      .sort({ updatedAt: -1 })
      .skip(skip)
      .limit(parsedLimit)
      .lean(),
    Lead.countDocuments(filter),
  ])

  return success(res, {
    leads: leads.map(mapLeadByScoreRow),
    total,
    page: parsedPage,
    limit: parsedLimit,
  })
})

exports.updateLeadTemperature = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const { temperature } = req.body

  if (!temperature || !LEAD_TEMPERATURES.includes(temperature)) {
    return badRequest(res, 'temperature is required and must be hot, warm, or cold')
  }

  const lead = await Lead.findById(leadId)
  if (!lead) return notFound(res, 'Lead not found')

  const result = await setLeadTemperatureManual(lead, temperature, req.user._id)
  await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'temperature', includeScoreRow: true })
  return success(res, { lead: result })
})

exports.updateLifecycle = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const { lifecycleStatus, note, completeCurrentStep } = req.body

  const lead = await Lead.findById(leadId)
  if (!lead) return notFound(res, 'Lead not found')

  let resolvedStatus = lifecycleStatus

  if (completeCurrentStep === true) {
    const result = await completePlantLifecycleStep(lead, req.user, { note })
    if (result.error) return badRequest(res, result.error)
    resolvedStatus = result.nextStatus
  } else {
    if (!lifecycleStatus) {
      return badRequest(res, 'Send lifecycleStatus or completeCurrentStep: true')
    }
    if (!LIFECYCLE_STAGES.includes(lifecycleStatus)) {
      return badRequest(res, 'Invalid lifecycle status')
    }
    setLeadLifecycleStage(lead, lifecycleStatus, req.user._id)
    await lead.save()
    resolvedStatus = lifecycleStatus
  }

  let addedNote = null
  if (note !== undefined && note !== null && String(note).trim() && completeCurrentStep !== true) {
    try {
      addedNote = await appendLeadNote(lead, note, req.user._id)
    } catch (err) {
      if (err.code === 'NOTE_REQUIRED') return badRequest(res, err.message)
      throw err
    }
  }

  await auditService.log({
    type: 'lead',
    action: AUDIT_ACTIONS.LEAD_LIFECYCLE_UPDATED,
    leadId,
    customerId: lead.customerId,
    performedBy: req.user._id,
    metadata: {
      lifecycleStatus: resolvedStatus,
      completeCurrentStep: completeCurrentStep === true,
      noteAdded: !!addedNote,
    },
  })
  await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'lifecycle', includeScoreRow: true })

  const data = { lead: enrichLeadDocument(lead) }
  if (addedNote) data.note = addedNote

  const inPlantPipeline =
    PLANT_LIFECYCLE_STAGES.includes(lead.lifecycleStatus) ||
    PLANT_LIFECYCLE_STAGES.includes(resolvedStatus)
  if (inPlantPipeline) {
    const [assignedSales, stepDetails] = await Promise.all([
      User.findById(lead.assignedSales).select('_id name email role').lean(),
      ProjectStepDetail.find({ leadId: lead._id }).lean(),
    ])
    const projectLifecycle = buildPlantProjectLifecycle(lead.toObject(), { assignedSales, stepDetails })
    data.projectLifecycle = projectLifecycle
    data.lifecycleSteps = projectLifecycle.steps
  }

  return success(res, data)
})

exports.getScoringToday = asyncHandler(async (req, res) => {
  const dateFilter = buildDateFilter(req.query, 'leadScoring.lastScoredAt')

  const filter = Object.keys(dateFilter).length
    ? dateFilter
    : { 'leadScoring.lastScoredAt': { $gte: startOfDay(new Date()), $lte: endOfDay(new Date()) } }

  const leads = await Lead.find(filter)
    .populate('customerId')
    .populate('assignedSales')
    .sort({ 'leadScoring.score': -1 })
    .lean()

  return success(res, { leads })
})

exports.exportLeadsExcel = asyncHandler(async (req, res) => {
  const filter = await buildAdminLeadFilter(req.query)
  if (filter?.error) return badRequest(res, filter.error)
  const result = await exportLeadsToExcelAndS3({
    filter,
    s3KeyPrefix: `exports/admin/${req.user._id}`,
  })
  return success(res, result)
})

exports.getAllLeads = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20 } = req.query
  const filter = await buildAdminLeadFilter(req.query)
  if (filter?.error) return badRequest(res, filter.error)

  const parsedPage = Math.max(parseInt(page, 10) || 1, 1)
  const parsedLimit = Math.max(parseInt(limit, 10) || 20, 1)
  const skip = (parsedPage - 1) * parsedLimit

  const [leads, total] = await Promise.all([
    Lead.find(filter)
      .populate('customerId')
      .populate('assignedSales')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parsedLimit)
      .lean(),
    Lead.countDocuments(filter),
  ])

  const leadIds = leads.map(l => l._id)
  const budgets = await ProjectBudget.find({ leadId: { $in: leadIds } }).lean()
  const { resolveTotalBudget } = require('../../utils/budgetVsActual.util')
  const budgetMap = new Map(budgets.map(b => [String(b.leadId), b]))

  const result = leads.map(l => enrichLeadDocument({
    ...l,
    budget: (() => {
      const b = budgetMap.get(String(l._id))
      if (!b) return null
      const total = resolveTotalBudget(b)
      return {
        totalBudget: total,
        customLines: b.customLines || [],
        expectedProfit: (l.quoteValue || 0) - total,
      }
    })(),
  }))

  return success(res, {
    leads: result,
    total,
    page: parsedPage,
    limit: parsedLimit,
    listFilters: leadListScoreFilterMeta(req.query),
  })
})

exports.getAiHandledLeads = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20 } = req.query
  const parsedPage = Math.max(parseInt(page, 10) || 1, 1)
  const parsedLimit = Math.max(parseInt(limit, 10) || 20, 1)
  const skip = (parsedPage - 1) * parsedLimit

  const filter = {
    isDeleted: { $ne: true },
    isArchived: { $ne: true },
    isHandedToSales: false,
    assignedSales: null,
    isStaffChatActive: { $ne: true },
  }
  applyBusinessUnitFilter(filter, req.query.businessUnit)
  const [leads, total] = await Promise.all([
    Lead.find(filter)
      .populate({ path: 'customerId', select: 'firstName email' })
      .select('_id jobId customerId buildingType businessUnit location lifecycleStatus leadScoring createdAt source')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parsedLimit)
      .lean(),
    Lead.countDocuments(filter),
  ])

  return success(res, { leads: leads.map(enrichLeadDocument), total })
})

exports.getSignedContracts = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20 } = req.query
  const parsedPage = Math.max(parseInt(page, 10) || 1, 1)
  const parsedLimit = Math.max(parseInt(limit, 10) || 20, 1)
  const skip = (parsedPage - 1) * parsedLimit

  const filter = { isDeleted: { $ne: true }, isArchived: { $ne: true }, 'documents.type': 'contract' }
  applyBusinessUnitFilter(filter, req.query.businessUnit)
  const [leads, total] = await Promise.all([
    Lead.find(filter)
      .populate({ path: 'customerId', select: 'firstName' })
      .populate({ path: 'assignedSales', select: 'name' })
      .select('_id jobId projectName businessUnit customerId assignedSales documents lifecycleStatus source')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parsedLimit)
      .lean(),
    Lead.countDocuments(filter),
  ])

  const contracts = leads.map(l => {
    const contractDoc = l.documents?.find(d => d.type === 'contract')
    return withProjectIdFields({
      _id: l._id,
      projectName: l.projectName || '',
      ...businessUnitFields(l),
      customerId: l.customerId,
      agreementUploadedAt: contractDoc?.uploadedAt || null,
      assignedSales: l.assignedSales,
      lifecycleStatus: l.lifecycleStatus,
      ...leadSourceFields(l.source),
    }, l.jobId)
  })

  return success(res, { contracts, total })
})

exports.getTerminatedLeads = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20 } = req.query
  const parsedPage = Math.max(parseInt(page, 10) || 1, 1)
  const parsedLimit = Math.max(parseInt(limit, 10) || 20, 1)
  const skip = (parsedPage - 1) * parsedLimit

  const filter = { isDeleted: { $ne: true }, isTerminated: true }
  applyBusinessUnitFilter(filter, req.query.businessUnit)
  const [leads, total] = await Promise.all([
    Lead.find(filter)
      .populate({ path: 'customerId', select: 'firstName' })
      .populate({ path: 'assignedSales', select: 'name' })
      .select('_id jobId projectName businessUnit customerId assignedSales terminatedAt terminationReason lifecycleStatus source')
      .sort({ terminatedAt: -1 })
      .skip(skip)
      .limit(parsedLimit)
      .lean(),
    Lead.countDocuments(filter),
  ])

  return success(res, { projects: leads.map(enrichLeadDocument), total })
})

exports.getArchivedLeads = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20 } = req.query
  const parsedPage = Math.max(parseInt(page, 10) || 1, 1)
  const parsedLimit = Math.max(parseInt(limit, 10) || 20, 1)
  const skip = (parsedPage - 1) * parsedLimit

  const filter = buildArchivedLeadListFilter()
  applyBusinessUnitFilter(filter, req.query.businessUnit)
  const [leads, total] = await Promise.all([
    Lead.find(filter)
      .populate({ path: 'customerId', select: 'firstName email' })
      .populate({ path: 'assignedSales', select: 'name' })
      .populate({ path: 'archivedBy', select: 'name' })
      .select('_id jobId projectName businessUnit customerId assignedSales archivedAt archiveReason lifecycleStatus isTerminated source')
      .sort({ archivedAt: -1 })
      .skip(skip)
      .limit(parsedLimit)
      .lean(),
    Lead.countDocuments(filter),
  ])

  return success(res, { leads: leads.map(enrichLeadDocument), total, page: parsedPage, limit: parsedLimit })
})

exports.createLead = asyncHandler(async (req, res) => {
  const { customerId } = req.body

  const customer = await Customer.findById(customerId)
  if (!customer) return notFound(res, 'Customer not found')

  const contact = await saveManualContactOnCustomer(customer, req.body)
  if (contact.error) return badRequest(res, contact.error)

  const { payload: leadPayload, error: leadError } = buildLeadCreatePayload(req.body, {
    customerId,
    assignedBy: req.user._id,
    defaultSource: 'manual',
    acceptSource: true,
  })
  if (leadError) return badRequest(res, leadError)

  if (leadPayload.projectName) {
    const existingLead = await Lead.findOne({
      customerId,
      isDeleted: { $ne: true },
      projectName: { $regex: new RegExp(`^${escapeRegex(leadPayload.projectName)}$`, 'i') },
    })
      .select('_id projectName lifecycleStatus assignedSales isTerminated')
      .lean()
    if (existingLead) {
      return badRequest(
        res,
        'A project with this name already exists for this customer. Please edit the existing lead instead.',
        { existingLead }
      )
    }
  }

  const lead = await Lead.create(leadPayload)

  await auditService.log({
    type: 'lead',
    action: AUDIT_ACTIONS.LEAD_CREATED,
    leadId: lead._id,
    customerId,
    performedBy: req.user._id,
    metadata: { source: lead.source, projectName: lead.projectName, assignedSales: lead.assignedSales },
  })
  await leadListSocket.emitLeadListCreated(lead._id, {
    trigger: 'admin_create_lead',
    actorUserId: req.user._id,
  })

  await syncLeadBuildings(lead, { createdBy: req.user._id })

  return created(res, { lead: enrichLeadDocument(lead) })
})

exports.importLeads = asyncHandler(async (req, res) => {
  const { runLeadImport } = require('../../utils/runLeadImport')
  const ctx = {
    createdByUserId: req.user._id,
    useRoundRobin: true,
    defaultBusinessUnit: req.body.businessUnit,
  }

  try {
    const out = await runLeadImport(req, ctx, { panel: 'admin' })
    return res.status(out.httpStatus || 200).json({
      success: true,
      message: out.message || 'Success',
      data: out.payload,
    })
  } catch (err) {
    if (err.code === 'LEAD_IMPORT_NO_PAYLOAD') return badRequest(res, err.message)
    return badRequest(res, err.message || 'Invalid import file')
  }
})

const { getLeadImportJobStatus } = require('../../utils/leadImportJob.controller')
exports.getLeadImportJobStatus = getLeadImportJobStatus(false)

exports.editLead = asyncHandler(async (req, res) => {
  const { leadId } = req.params

  const lead = await Lead.findById(leadId)
  if (!lead || lead.isDeleted) return notFound(res, 'Lead not found')

  const previousBusinessUnit = lead.businessUnit || null
  const { error: updateError, lifecycleStatus } = applyLeadUpdateFromBody(lead, req.body)
  if (updateError) return badRequest(res, updateError)

  let customer = null
  const touchesCustomer =
    req.body.firstName !== undefined ||
    req.body.lastName !== undefined ||
    req.body.email !== undefined ||
    req.body.phone !== undefined ||
    req.body.countryCode !== undefined
  if (touchesCustomer) {
    customer = await Customer.findById(lead.customerId)
    if (!customer) return notFound(res, 'Customer not found')
    const name = applyCustomerNameUpdate(customer, req.body)
    if (name.error) return badRequest(res, name.error)
    const contact = await applyCustomerContactUpdate(customer, req.body)
    if (contact.error) return badRequest(res, contact.error)
    if (name.changed || contact.changed) await customer.save()
  }

  if (req.body.projectName !== undefined && lead.projectName) {
    const duplicate = await Lead.findOne({
      customerId: lead.customerId,
      _id: { $ne: lead._id },
      isDeleted: { $ne: true },
      projectName: { $regex: new RegExp(`^${escapeRegex(lead.projectName)}$`, 'i') },
    })
      .select('_id projectName')
      .lean()
    if (duplicate) {
      return badRequest(
        res,
        'A project with this name already exists for this customer. Please use a different project name.',
        { existingLead: duplicate }
      )
    }
  }

  if (lifecycleStatus && LIFECYCLE_STAGES.includes(lifecycleStatus)) {
    setLeadLifecycleStage(lead, lifecycleStatus, req.user._id)
  }

  await lead.save()

  if (req.body.numberOfBuildings !== undefined) {
    await syncLeadBuildings(lead, {
      numberOfBuildings: lead.numberOfBuildings,
      createdBy: req.user._id,
    })
  }

  await auditService.log({
    type: 'lead',
    action: AUDIT_ACTIONS.LEAD_EDITED,
    leadId,
    customerId: lead.customerId,
    performedBy: req.user._id,
    metadata:
      req.body.businessUnit !== undefined
        ? { ...req.body, previousBusinessUnit, businessUnit: lead.businessUnit || null }
        : req.body,
  })
  await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'lead_edited', includeScoreRow: true })

  return success(res, {
    lead: enrichLeadDocument(lead),
    ...(customer ? { customer: customer.toJSON() } : {}),
  })
})

exports.assignLead = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const { employeeId } = req.body

  const [lead, employee] = await Promise.all([Lead.findById(leadId), User.findById(employeeId)])
  if (!lead) return notFound(res, 'Lead not found')
  if (!employee) return notFound(res, 'Employee not found')

  lead.assignedSales = employeeId
  lead.isHandedToSales = true
  lead.assigningHistory.push({ employeeId, method: 'manual', assignedBy: req.user._id, assignedAt: new Date() })
  await lead.save()

  await auditService.log({
    type: 'lead',
    action: AUDIT_ACTIONS.LEAD_ASSIGNED_MANUAL,
    leadId,
    customerId: lead.customerId,
    performedBy: req.user._id,
    metadata: { assignedTo: employeeId, employeeName: employee.name },
  })

  const fullLead = await Lead.findById(leadId).populate('customerId').populate('assignedSales').lean()

  const isSelfAssign = String(employeeId) === String(req.user._id)
  if (!isSelfAssign) {
    if (global.io) {
      global.io.of('/admin').to(`user:${employeeId}`).emit('lead_assigned', { leadId, lead: fullLead })
    }

    await notifyStaffUser(employeeId, {
      leadId,
      title: 'Lead assigned to you',
      body: `${fullLead?.projectName || 'Lead'}${fullLead?.jobId ? ` (${fullLead.jobId})` : ''} was assigned to you.`,
      type: 'lead',
      priority: 'high',
      refId: leadId,
      refModel: 'Lead',
    })
  }

  await leadListSocket.emitLeadListUpdated(leadId, {
    trigger: 'assigned',
    actorUserId: req.user._id,
  })

  return success(res, { lead: enrichLeadDocument(fullLead) }, 'Lead assigned successfully')
})

exports.getLeadDetail = asyncHandler(async (req, res) => {
  const { leadId } = req.params

  const lead = await Lead.findById(leadId)
    .populate({ path: 'assignedSales', select: '_id name email role isActive' })
    .lean()
  if (!lead || lead.isDeleted) return notFound(res, 'Lead not found')

  const [
    customer, quotations, auditLogs, activityLogs, followUps,
    invoices, buildings, budget, recentMessages,
  ] = await Promise.all([
    Customer.findById(lead.customerId)
      .select('_id customerId firstName lastName email phone company location facebookPsid')
      .lean(),
    Quotation.find({ leadId }).sort({ versionNumber: -1, createdAt: -1 }).lean(),
    AuditLog.find({ leadId, type: { $ne: 'activity' } }).sort({ createdAt: -1 }).lean(),
    AuditLog.find({ leadId, type: 'activity' }).sort({ createdAt: -1 }).lean(),
    FollowUp.find({ leadId }).sort({ followUpDate: 1 }).lean(),
    Invoice.find({ leadId }).populate('paidBy').sort({ createdAt: -1 }).lean(),
    Building.find({ leadId }).sort({ buildingNumber: 1 }).lean(),
    ProjectBudget.findOne({ leadId }).lean(),
    Message.find({ leadId }).sort({ createdAt: -1 }).limit(20).lean().then(m => m.reverse()),
  ])

  const flaggedQuotations = quotations.map((q, i) => ({
    ...q,
    isLatest: i === 0,
    approval: q.approval
      ? { ...q.approval, history: [...(q.approval.history || [])].reverse() }
      : q.approval,
  }))
  const totalPaid = invoices.filter(i => i.status === 'paid').reduce((s, i) => s + (i.totalAmount || 0), 0)
  const totalPending = invoices.filter(i => ['sent', 'overdue'].includes(i.status)).reduce((s, i) => s + (i.totalAmount || 0), 0)

  const budgetOut = budget ? formatLeadBudgetPayload(budget, lead) : null

  const leadNotes = await formatLeadNotes(lead)

  let projectLifecycle = null
  if (PLANT_LIFECYCLE_STAGES.includes(lead.lifecycleStatus)) {
    const stepDetails = await ProjectStepDetail.find({ leadId }).lean()
    projectLifecycle = buildPlantProjectLifecycle(lead, {
      assignedSales: lead.assignedSales,
      stepDetails,
    })
  }

  const metaLeadAd =
  lead.source === 'meta_lead_ads' ? await leadAds.getSubmissionForLead(leadId) : null

  return success(res, {
    lead: enrichLeadDocument(lead),
    chatControl: buildLeadDetailChatControl(lead, customer),
    lifecycle: {
      status: lead.lifecycleStatus || '',
      history: Array.isArray(lead.lifecycleHistory) ? lead.lifecycleHistory : [],
    },
    projectLifecycle,
    customer,
    rfq: { aiQuoteData: lead.aiQuoteData, aiContextSummary: lead.aiContextSummary },
    quotations: flaggedQuotations,
    auditLog: auditLogs,
    activityLog: activityLogs,
    followUps,
    payments: {
      invoices: invoices.map((inv) => ({
        ...inv,
        approval: inv.approval
          ? { ...inv.approval, history: [...(inv.approval.history || [])].reverse() }
          : inv.approval,
      })),
      totalPaid,
      totalPending,
      totalInvoices: invoices.length,
    },
    buildings,
    budget: budgetOut,
    recentMessages: recentMessages.map(withMessageSource),
    metaLeadAd,
    leadNotes,
    shipments: [],
  })
})

exports.getLeadNotes = asyncHandler(async (req, res) => {
  const { leadId } = req.params

  const lead = await Lead.findById(leadId).select('leadNotes projectName jobId customerId').lean()
  if (!lead) return notFound(res, 'Lead not found')

  const notes = await formatLeadNotes(lead)

  return success(res, {
    leadId: lead._id,
    projectName: lead.projectName || '',
    jobId: lead.jobId || null,
    notes,
    total: notes.length,
  })
})

exports.createLeadNote = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const { note } = req.body

  const lead = await Lead.findById(leadId)
  if (!lead) return notFound(res, 'Lead not found')

  try {
    const entry = await appendLeadNote(lead, note, req.user._id)
    return success(res, { note: entry }, 'Note added')
  } catch (err) {
    if (err.code === 'NOTE_REQUIRED') return badRequest(res, err.message)
    throw err
  }
})

exports.updateLeadNote = asyncHandler(async (req, res) => {
  const { leadId, noteId } = req.params
  const { note } = req.body
  const lead = await Lead.findById(leadId)
  if (!lead) return notFound(res, 'Lead not found')

  try {
    const entry = await updateLeadNote(lead, noteId, note, req.user._id, { role: req.user.role })
    return success(res, { note: entry }, 'Note updated')
  } catch (err) {
    if (err.code === 'NOTE_REQUIRED') return badRequest(res, err.message)
    if (err.code === 'NOTE_NOT_FOUND') return notFound(res, err.message)
    if (err.code === 'NOTE_FORBIDDEN') return forbidden(res, err.message)
    throw err
  }
})

exports.deleteLeadNote = asyncHandler(async (req, res) => {
  const { leadId, noteId } = req.params
  const lead = await Lead.findById(leadId)
  if (!lead) return notFound(res, 'Lead not found')

  try {
    await deleteLeadNote(lead, noteId, req.user._id, { role: req.user.role })
    return success(res, null, 'Note deleted')
  } catch (err) {
    if (err.code === 'NOTE_NOT_FOUND') return notFound(res, err.message)
    if (err.code === 'NOTE_FORBIDDEN') return forbidden(res, err.message)
    throw err
  }
})

exports.getLeadTimeline = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const dateFilter = buildDateFilter(req.query, 'createdAt')

  const timeline = await AuditLog.find({ leadId, type: 'lead', ...dateFilter })
    .populate('performedBy')
    .sort({ createdAt: -1 })
    .lean()

  return success(res, { timeline })
})

exports.getLeadDocuments = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const { type } = req.query

  const lead = await Lead.findById(leadId)
    .select('jobId projectName documents')
    .lean()
  if (!lead) return notFound(res, 'Lead not found')

  let documents = lead.documents || []
  if (type) documents = documents.filter((d) => d.type === type)

  const uploaderIds = [
    ...new Set(documents.map((d) => d.uploadedBy).filter(Boolean).map(String)),
  ]
  const uploaders = uploaderIds.length
    ? await User.find({ _id: { $in: uploaderIds } }).select('_id name email role').lean()
    : []
  const uploaderMap = new Map(uploaders.map((u) => [String(u._id), u]))

  const formattedDocuments = [...documents]
    .sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt))
    .map((doc) => ({
      _id: doc._id,
      url: doc.url,
      name: doc.name,
      type: doc.type,
      uploadedAt: doc.uploadedAt,
      uploadedBy: doc.uploadedBy
        ? uploaderMap.get(String(doc.uploadedBy)) || { _id: doc.uploadedBy }
        : null,
    }))

  return success(res, {
    project: {
      _id: lead._id,
      projectName: lead.projectName || '',
      jobId: lead.jobId,
    },
    documents: formattedDocuments,
    total: formattedDocuments.length,
  })
})

exports.setLeadBudget = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const { materialBudget, logisticBudget, productionBudget, shipperBudget, otherCost, customLines } = req.body

  const lead = await Lead.findById(leadId).lean()
  if (!lead) return notFound(res, 'Lead not found')

  const budget = await saveProjectBudgetForLead({
    leadId,
    lead,
    userId: req.user._id,
    patch: {
      materialBudget,
      logisticBudget,
      productionBudget,
      shipperBudget,
      otherCost,
      customLines,
    },
  })

  return success(res, { budget })
})

exports.getLeadBudget = asyncHandler(async (req, res) => {
  const { leadId } = req.params

  const lead = await Lead.findById(leadId).lean()
  if (!lead) return notFound(res, 'Lead not found')

  const budget = await ProjectBudget.findOne({ leadId }).lean()
  if (!budget) return success(res, { budget: null })

  return success(res, { budget: formatLeadBudgetPayload(budget, lead) })
})

/** Per-card Update on preset categories (Material, Logistic, …). */
exports.updateBudgetPresetCategory = asyncHandler(async (req, res) => {
  const { leadId, categoryKey } = req.params
  const field = BUDGET_PRESET_KEY_TO_FIELD[categoryKey]
  if (!field) return badRequest(res, 'Invalid categoryKey')

  const amount = Number(req.body.amount)
  if (Number.isNaN(amount) || amount < 0) {
    return badRequest(res, 'amount must be a non-negative number')
  }

  const lead = await Lead.findById(leadId).lean()
  if (!lead) return notFound(res, 'Lead not found')

  const budget = await saveProjectBudgetForLead({
    leadId,
    lead,
    userId: req.user._id,
    patch: { [field]: amount },
  })

  return success(res, { budget })
})

/** Add a dynamic budget category card (Budget Planning + Add). */
exports.addBudgetCustomLine = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const lead = await Lead.findById(leadId).lean()
  if (!lead) return notFound(res, 'Lead not found')

  const [line] = normalizeCustomLines([req.body])
  if (!line) return badRequest(res, 'label is required')

  const existing = await ProjectBudget.findOne({ leadId }).lean()
  const customLines = [...(existing?.customLines || [])]
  if (customLines.some((c) => c.key === line.key)) {
    return badRequest(res, 'A budget line with this key already exists')
  }
  customLines.push(line)

  const budget = await saveProjectBudgetForLead({
    leadId,
    lead,
    userId: req.user._id,
    patch: { customLines },
  })

  return created(res, { budget, line })
})

/** Update one dynamic budget line (amount, label, expenseCategories). */
exports.updateBudgetCustomLine = asyncHandler(async (req, res) => {
  const { leadId, lineKey } = req.params
  const lead = await Lead.findById(leadId).lean()
  if (!lead) return notFound(res, 'Lead not found')

  const existing = await ProjectBudget.findOne({ leadId }).lean()
  const idx = (existing?.customLines || []).findIndex((c) => c.key === lineKey)
  if (idx === -1) return notFound(res, 'Budget line not found')

  const merged = {
    ...existing.customLines[idx],
    ...req.body,
    key: lineKey,
  }
  const [normalized] = normalizeCustomLines([merged])
  if (!normalized) return badRequest(res, 'label is required')

  const customLines = [...existing.customLines]
  customLines[idx] = normalized

  const budget = await saveProjectBudgetForLead({
    leadId,
    lead,
    userId: req.user._id,
    patch: { customLines },
  })

  return success(res, { budget, line: normalized })
})

/** Remove a dynamic budget category (preset cards cannot be deleted). */
exports.deleteBudgetCustomLine = asyncHandler(async (req, res) => {
  const { leadId, lineKey } = req.params
  const lead = await Lead.findById(leadId).lean()
  if (!lead) return notFound(res, 'Lead not found')

  const existing = await ProjectBudget.findOne({ leadId }).lean()
  const customLines = (existing?.customLines || []).filter((c) => c.key !== lineKey)
  if (customLines.length === (existing?.customLines || []).length) {
    return notFound(res, 'Budget line not found')
  }

  const budget = await saveProjectBudgetForLead({
    leadId,
    lead,
    userId: req.user._id,
    patch: { customLines },
  })

  return success(res, { budget }, 'Budget line removed')
})

exports.approveBOM = asyncHandler(async (req, res) => {
  const { leadId, buildingId } = req.params
  const { action, note } = req.body

  if (!['approved', 'rejected'].includes(action)) {
    return badRequest(res, 'action must be approved or rejected')
  }
  if (action === 'rejected' && !note) {
    return badRequest(res, 'note is required when rejecting')
  }

  const building = await Building.findOneAndUpdate(
    { _id: buildingId, leadId },
    { status: action === 'approved' ? 'bom_approved' : 'bom_pending' },
    { new: true }
  )
  if (!building) return notFound(res, 'Building not found')

  const po = await POOrder.findOne({ leadId, status: 'approved' }).select('assignedTo').lean()
  if (po?.assignedTo && global.io) {
    global.io.of('/admin').to(`user:${po.assignedTo}`).emit('bom_review_complete', {
      leadId,
      buildingId,
      buildingNumber: building.buildingNumber,
      action,
      note: note || '',
    })
  }

  await auditService.log({
    type: 'lead',
    action: action === 'approved' ? AUDIT_ACTIONS.BOM_APPROVED : AUDIT_ACTIONS.BOM_REJECTED,
    leadId,
    customerId: building.customerId,
    performedBy: req.user._id,
    metadata: { buildingId, buildingNumber: building.buildingNumber, note: note || '' },
  })

  return success(res, { building })
})

exports.terminateLead = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const { reason } = req.body

  if (!reason || !reason.trim()) return badRequest(res, 'reason is required')

  const lead = await Lead.findById(leadId)
  if (!lead || lead.isDeleted) return notFound(res, 'Lead not found')

  lead.isTerminated = true
  lead.terminationReason = reason.trim()
  lead.terminatedAt = new Date()
  await lead.save()

  await auditService.log({
    type: 'lead',
    action: AUDIT_ACTIONS.LEAD_TERMINATED,
    leadId,
    customerId: lead.customerId,
    performedBy: req.user._id,
    metadata: { reason },
  })
  await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'terminated' })

  return success(res, { lead: enrichLeadDocument(lead) })
})

exports.archiveLead = asyncHandler(async (req, res) => {
  const { leadId } = req.params
  const reason = req.body?.reason != null ? String(req.body.reason).trim() : ''

  const lead = await Lead.findById(leadId)
  if (!lead || lead.isDeleted) return notFound(res, 'Lead not found')
  if (lead.isArchived) return badRequest(res, 'Lead is already archived')

  lead.isArchived = true
  lead.archiveReason = reason
  lead.archivedAt = new Date()
  lead.archivedBy = req.user._id
  await lead.save()

  await auditService.log({
    type: 'lead',
    action: AUDIT_ACTIONS.LEAD_ARCHIVED,
    leadId,
    customerId: lead.customerId,
    performedBy: req.user._id,
    metadata: { reason },
  })
  await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'archived' })

  return success(res, { lead: enrichLeadDocument(lead) }, 'Lead archived')
})

exports.unarchiveLead = asyncHandler(async (req, res) => {
  const { leadId } = req.params

  const lead = await Lead.findById(leadId)
  if (!lead || lead.isDeleted) return notFound(res, 'Lead not found')
  if (!lead.isArchived) return badRequest(res, 'Lead is not archived')

  lead.isArchived = false
  lead.archiveReason = ''
  lead.archivedAt = null
  lead.archivedBy = null
  await lead.save()

  await auditService.log({
    type: 'lead',
    action: AUDIT_ACTIONS.LEAD_UNARCHIVED,
    leadId,
    customerId: lead.customerId,
    performedBy: req.user._id,
  })
  await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'unarchived', includeScoreRow: true })

  return success(res, { lead: enrichLeadDocument(lead) }, 'Lead restored to active list')
})

exports.deleteLead = asyncHandler(async (req, res) => {
  const { leadId } = req.params

  const lead = await Lead.findById(leadId)
  if (!lead || lead.isDeleted) return notFound(res, 'Lead not found')

  lead.isDeleted = true
  lead.deletedAt = new Date()
  lead.deletedBy = req.user._id
  await lead.save()

  await auditService.log({
    type: 'lead',
    action: AUDIT_ACTIONS.LEAD_DELETED,
    leadId,
    customerId: lead.customerId,
    performedBy: req.user._id,
    metadata: {
      projectName: lead.projectName || '',
      jobId: lead.jobId || '',
    },
  })
  await leadListSocket.emitLeadListUpdated(leadId, { trigger: 'deleted' })

  return success(res, { lead: enrichLeadDocument(lead) }, 'Lead deleted successfully')
})

exports.createProjectForCustomer = asyncHandler(async (req, res) => {
  const { customerId } = req.params

  const customer = await Customer.findById(customerId)
  if (!customer) return notFound(res, 'Customer not found')

  const contact = await saveManualContactOnCustomer(customer, req.body)
  if (contact.error) return badRequest(res, contact.error)

  const { payload: leadPayload, error: leadError } = buildLeadCreatePayload(req.body, {
    customerId,
    assignedBy: req.user._id,
    defaultSource: 'manual',
    acceptSource: false,
  })
  if (leadError) return badRequest(res, leadError)

  if (leadPayload.projectName) {
    const existingLead = await Lead.findOne({
      customerId,
      isDeleted: { $ne: true },
      projectName: { $regex: new RegExp(`^${escapeRegex(leadPayload.projectName)}$`, 'i') },
    })
      .select('_id projectName lifecycleStatus assignedSales isTerminated')
      .lean()
    if (existingLead) {
      return badRequest(
        res,
        'A project with this name already exists for this customer. Please edit the existing lead instead.',
        { existingLead }
      )
    }
  }

  let salesEmployeeId = leadPayload.assignedSales
  if (!salesEmployeeId) {
    const lastLead = await Lead.findOne({ customerId, isDeleted: { $ne: true } }).sort({ createdAt: -1 }).lean()
    if (lastLead?.assignedSales) {
      const prevRep = await User.findById(lastLead.assignedSales).lean()
      if (prevRep && prevRep.isActive === true) salesEmployeeId = lastLead.assignedSales
    }
  }

  const lead = await Lead.create({
    ...leadPayload,
    assignedSales: salesEmployeeId,
    isHandedToSales: !!salesEmployeeId,
    assigningHistory: salesEmployeeId
      ? [{ employeeId: salesEmployeeId, method: 'manual', assignedBy: req.user._id, assignedAt: new Date() }]
      : [],
  })

  await auditService.log({
    type: 'lead',
    action: AUDIT_ACTIONS.LEAD_CREATED,
    leadId: lead._id,
    customerId,
    performedBy: req.user._id,
    metadata: { source: lead.source, projectName: lead.projectName, assignedSales: salesEmployeeId },
  })
  await leadListSocket.emitLeadListCreated(lead._id, {
    trigger: 'admin_create_project',
    actorUserId: req.user._id,
  })

  await syncLeadBuildings(lead, { createdBy: req.user._id })

  return created(res, { lead: enrichLeadDocument(lead) })
})
