const bcrypt = require('bcryptjs')
const User = require('../../models/User')
const Lead = require('../../models/Lead')
const FollowUp = require('../../models/FollowUp')
const Invoice = require('../../models/Invoice')
const Quotation = require('../../models/Quotation')
const Escalation = require('../../models/Escalation')
const Task = require('../../models/Task')
const Delivery = require('../../models/Delivery')
const POOrder = require('../../models/POOrder')
const { ownershipBlockReason } = require('../../utils/employeeOwnership.util')
const DrawingDocument = require('../../models/DrawingDocument')
const BOMJob = require('../../models/BOMJob')
const Building = require('../../models/Building')
const { buildDeliveryCard } = require('../construction/delivery.controller')
const { FINANCIAL_TRACKING_LIFECYCLE_STAGES } = require('../../utils/financialProjectScope')

// Shared by plant + construction detail — table shape for the "Assigned Projects" tab.
const buildAssignedProjectsTable = async (leadIds) => {
  const [leads, buildingCounts] = await Promise.all([
    Lead.find({ _id: { $in: leadIds } })
      .populate({ path: 'customerId', select: 'firstName lastName' })
      .sort({ createdAt: -1 })
      .lean(),
    Building.aggregate([
      { $match: { leadId: { $in: leadIds } } },
      { $group: { _id: '$leadId', count: { $sum: 1 } } },
    ]),
  ])
  const buildingCountMap = new Map(buildingCounts.map((b) => [String(b._id), b.count]))

  return leads.map((lead) => ({
    leadId: lead._id,
    projectName: lead.projectName || '',
    jobId: lead.jobId || '',
    customerName: lead.customerId ? `${lead.customerId.firstName || ''} ${lead.customerId.lastName || ''}`.trim() : '',
    buildingsCount: buildingCountMap.get(String(lead._id)) || 0,
    status: lead.lifecycleStatus,
    projectValue: lead.quoteValue ?? 0,
  }))
}
const roundRobinService = require('../../services/roundRobin.service')
const auditService = require('../../services/audit.service')
const mailer = require('../../services/email/mailer')
const { success, created, notFound, badRequest, forbidden } = require('../../utils/apiResponse')
const asyncHandler = require('../../utils/asyncHandler')
const { resolveEmployeeRole, attachRoleDisplay } = require('../../utils/customRole.util')
const { buildDateFilter } = require('../../utils/dateRange')
const { AUDIT_ACTIONS, CLOSED_STAGES } = require('../../config/constants')
const { enrichLeadDocument } = require('../../utils/leadProjectId')
const { formatLog, getEmployeesAuditLog } = require('../../services/auditActivity.service')
const { buildEmployeeProfile } = require('../../services/admin/employeeProfile.service')
const { kickStaffSession } = require('../../utils/staffSession')
const EMPLOYEE_BASE_FILTER = { role: { $ne: 'admin' } }
const EMAIL_SEND_TIMEOUT_MS = 5000
const toBoolean = (value, fallback = false) => {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  const normalized = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'y'].includes(normalized)) return true
  if (['0', 'false', 'no', 'n'].includes(normalized)) return false
  return fallback
}

const mapEmployeeLeadRow = (lead) => {
  const jobId = lead.jobId || ''
  return {
    leadId: lead._id,
    clientName: lead.customerId?.firstName || '',
    jobId,
    projectId: jobId,
    projectName: lead.projectName || '',
    location: lead.location || '',
    lifecycleStatus: lead.lifecycleStatus,
    quoteValue: lead.quoteValue ?? 0,
    isTerminated: !!lead.isTerminated,
    createdAt: lead.createdAt,
    lead: enrichLeadDocument(lead),
  }
}

const requireMainAdminForAdminMutation = async (req, res) => {
  const requester = await User.findById(req.user._id).select('_id role isMainAdmin')
  if (!requester || requester.role !== 'admin') {
    forbidden(res, 'Only admins can perform this action')
    return null
  }
  if (!requester.isMainAdmin) {
    forbidden(res, 'Only main admin can create or manage admin users')
    return null
  }
  return requester
}

exports.getStats = asyncHandler(async (req, res) => {
  const dateFilter = buildDateFilter(req.query)

  const [total, active, byRole, topPerformerAgg] = await Promise.all([
    User.countDocuments({ ...dateFilter, ...EMPLOYEE_BASE_FILTER }),
    User.countDocuments({ ...dateFilter, ...EMPLOYEE_BASE_FILTER, isActive: true }),
    User.aggregate([
      { $match: { ...dateFilter, ...EMPLOYEE_BASE_FILTER } },
      { $group: { _id: '$role', count: { $sum: 1 } } },
    ]),
    Lead.aggregate([
      { $match: { assignedSales: { $ne: null }, lifecycleStatus: { $in: CLOSED_STAGES } } },
      { $group: { _id: '$assignedSales', closedLeads: { $sum: 1 } } },
      { $sort: { closedLeads: -1 } },
      { $limit: 1 },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'employee' } },
      { $unwind: '$employee' },
      { $project: { _id: 0, employeeId: '$employee._id', name: '$employee.name', closedLeads: 1 } },
    ]),
  ])

  return success(res, {
    total,
    active,
    byRole,
    topPerformer: topPerformerAgg[0] || null,
  })
})

// GET /admin/employees/performance — "Sales Employee Performance" screen: revenue
// distribution pie chart + per-employee breakdown. Commission has no backend field yet
// (no rate is stored anywhere per employee), so it is intentionally omitted rather than
// faked — add a commissionRate field to User if that needs to become real.
exports.getPerformance = asyncHandler(async (req, res) => {
  const dateFilter = buildDateFilter(req.query)

  const employees = await User.find({ role: 'sales', ...dateFilter }).lean()

  const performance = await Promise.all(
    employees.map(async (emp) => {
      const [totalLeads, closedLeads, revenueAgg] = await Promise.all([
        Lead.countDocuments({ assignedSales: emp._id }),
        Lead.countDocuments({ assignedSales: emp._id, lifecycleStatus: { $in: CLOSED_STAGES } }),
        Invoice.aggregate([
          { $lookup: { from: 'leads', localField: 'leadId', foreignField: '_id', as: 'lead' } },
          { $unwind: '$lead' },
          {
            $match: {
              'lead.assignedSales': emp._id,
              status: 'paid',
              $or: [
                { 'lead.isRaisedToPO': true },
                { 'lead.lifecycleStatus': { $in: FINANCIAL_TRACKING_LIFECYCLE_STAGES } },
              ],
            },
          },
          { $group: { _id: null, total: { $sum: '$totalAmount' } } },
        ]),
      ])
      return {
        employee: { _id: emp._id, name: emp.name, email: emp.email },
        totalLeads,
        closedLeads,
        conversionRate: totalLeads > 0 ? Math.round((closedLeads / totalLeads) * 100) : 0,
        revenue: revenueAgg[0]?.total || 0,
      }
    })
  )

  const totalRevenue = performance.reduce((sum, p) => sum + p.revenue, 0)
  const withShare = performance
    .map((p) => ({ ...p, revenueSharePercent: totalRevenue > 0 ? Math.round((p.revenue / totalRevenue) * 100) : 0 }))
    .sort((a, b) => b.revenue - a.revenue)

  const topPerformer = withShare[0] || null

  return success(res, {
    performance: withShare,
    totalRevenue,
    totalDeals: performance.reduce((sum, p) => sum + p.closedLeads, 0),
    topPerformer,
  })
})

exports.getEmployeesAuditLog = asyncHandler(async (req, res) => {
  const result = await getEmployeesAuditLog(req.query)
  return success(res, result)
})

exports.getAllEmployees = asyncHandler(async (req, res) => {
  const { role, isActive, page = 1, limit = 20 } = req.query
  const dateFilter = buildDateFilter(req.query)

  const filter = { ...dateFilter, ...EMPLOYEE_BASE_FILTER }
  if (role && String(role).toLowerCase() !== 'admin') {
    if (String(role).startsWith('custom:')) filter.roleRef = String(role).slice(7)
    else filter.role = role
  }
  if (isActive !== undefined) filter.isActive = isActive === 'true'

  const { search } = req.query
  if (search) {
    filter.$or = [
      { name: { $regex: search, $options: 'i' } },
      { email: { $regex: search, $options: 'i' } },
    ]
  }

  const skip = (parseInt(page) - 1) * parseInt(limit)
  const employees = await User.find(filter)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(parseInt(limit))
    .lean()

  // The directory's work-volume column means something different per role — a lead count
  // is meaningless for a plant/construction/account employee — so compute the metric that
  // actually applies to each row instead of blanket-counting leads for everyone.
  const withCounts = await Promise.all(
    employees.map(async (emp) => {
      let workCount = 0
      let workLabel = ''
      if (emp.role === 'sales') {
        workCount = await Lead.countDocuments({ assignedSales: emp._id })
        workLabel = 'Leads'
      } else if (emp.role === 'construction') {
        workCount = await Task.countDocuments({ assignedTo: emp._id })
        workLabel = 'Tasks'
      } else if (emp.role === 'plant') {
        workCount = await POOrder.countDocuments({ assignedTo: emp._id })
        workLabel = 'PO Orders'
      } else if (emp.role === 'account') {
        workCount = await Invoice.countDocuments({ createdBy: emp._id })
        workLabel = 'Invoices'
      }
      return {
        ...emp,
        assignedLeadCount: emp.role === 'sales' ? workCount : 0, // kept for backward compatibility
        workCount,
        workLabel,
      }
    })
  )

  const total = await User.countDocuments(filter)
  return success(res, { employees: await attachRoleDisplay(withCounts), total })
})

exports.createEmployee = asyncHandler(async (req, res) => {
  const { name, email, phone, password, department, permissions, isActive } = req.body
  const resolvedRole = await resolveEmployeeRole({ role: req.body.role, roleRef: req.body.roleRef })
  if (resolvedRole.error) return badRequest(res, resolvedRole.error)
  const role = resolvedRole.role
  if (String(role || '').toLowerCase() === 'admin') {
    const requester = await requireMainAdminForAdminMutation(req, res)
    if (!requester) return
  }

  const normalizedEmail = String(email || '').toLowerCase().trim()
  const exists = await User.findOne({ email: normalizedEmail })
  if (exists) return badRequest(res, 'Email already in use')

  const hashed = await bcrypt.hash(password, 12)

  const userPayload = {
    name,
    email: normalizedEmail,
    password: hashed,
    phone,
    role,
    roleRef: resolvedRole.roleRef || null,
  }
  if (department !== undefined) userPayload.department = department
  if (permissions !== undefined) userPayload.permissions = permissions
  if (isActive !== undefined) userPayload.isActive = toBoolean(isActive, true)

  const user = await User.create(userPayload)

  if (role === 'sales') await roundRobinService.rebuildTracker()

  let credentialsEmailSent = true
  let credentialsEmailWarning = null
  try {
    const emailSendResult = await Promise.race([
      mailer
        .sendEmployeeCredentials({
          toEmail: user.email, name: user.name, role: user.role, tempPassword: password,
        })
        .then(() => ({ ok: true }))
        .catch((err) => ({ ok: false, err })),
      new Promise((resolve) =>
        setTimeout(
          () => resolve({ ok: false, err: new Error('Credentials email timed out') }),
          EMAIL_SEND_TIMEOUT_MS
        )
      ),
    ])

    if (!emailSendResult?.ok) {
      credentialsEmailSent = false
      credentialsEmailWarning = emailSendResult?.err?.message || 'Failed to send credentials email'
      console.error('[Employee] send credentials failed:', credentialsEmailWarning)
    }
  } catch (err) {
    credentialsEmailSent = false
    credentialsEmailWarning = err.message || 'Failed to send credentials email'
    console.error('[Employee] send credentials failed:', credentialsEmailWarning)
  }

  await auditService.log({
    type: 'user',
    action: AUDIT_ACTIONS.USER_CREATED,
    performedBy: req.user._id,
    metadata: { name, email, role, customRole: resolvedRole.roleDoc?.name || null, credentialsEmailSent, credentialsEmailWarning },
  })

  const [userOut] = await attachRoleDisplay([user.toObject()])
  delete userOut.password
  return created(
    res,
    { user: userOut, credentialsEmailSent, credentialsEmailWarning },
    credentialsEmailSent
      ? 'Employee created successfully'
      : 'Employee created, but credentials email could not be sent'
  )
})

// Sales employees are measured by their lead pipeline; every other role works against
// operational records instead (tasks, deliveries, PO orders, invoices) so the detail
// page shows a section that actually maps to what that role does day to day.
const getSalesDetail = async (employee) => {
  const [assignedLeads, followUpsTotal, followUpsCompleted, quotationsCreated, escalationsRaised, revenueAgg] =
    await Promise.all([
      Lead.find({ assignedSales: employee._id })
        .populate({ path: 'customerId', select: 'firstName lastName email customerId' })
        .sort({ createdAt: -1 })
        .lean(),
      FollowUp.countDocuments({ assignedTo: employee._id }),
      FollowUp.countDocuments({ assignedTo: employee._id, status: 'completed' }),
      Quotation.countDocuments({ createdBy: employee._id }),
      Escalation.countDocuments({ raisedBy: employee._id }),
      Invoice.aggregate([
        { $lookup: { from: 'leads', localField: 'leadId', foreignField: '_id', as: 'lead' } },
        { $unwind: '$lead' },
        {
          $match: {
            'lead.assignedSales': employee._id,
            status: 'paid',
            $or: [
              { 'lead.isRaisedToPO': true },
              { 'lead.lifecycleStatus': { $in: FINANCIAL_TRACKING_LIFECYCLE_STAGES } },
            ],
          },
        },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } },
      ]),
    ])

  const activeLeads = []
  const closedLeads = []
  for (const lead of assignedLeads) {
    const row = mapEmployeeLeadRow(lead)
    if (CLOSED_STAGES.includes(lead.lifecycleStatus)) closedLeads.push(row)
    else if (!lead.isTerminated) activeLeads.push(row)
  }

  const totalLeads = assignedLeads.length
  const closedCount = closedLeads.length

  return {
    section: 'sales',
    activeLeads,
    closedLeads,
    stats: {
      totalLeads,
      activeLeadsCount: activeLeads.length,
      closedLeadsCount: closedCount,
      conversionRate: totalLeads > 0 ? Math.round((closedCount / totalLeads) * 100) : 0,
      followUpsTotal,
      followUpsCompleted,
      followUpsCompletedPercentage: followUpsTotal > 0 ? Math.round((followUpsCompleted / followUpsTotal) * 100) : 0,
      quotationsCreated,
      escalationsRaised,
      revenueGenerated: revenueAgg[0]?.total || 0,
    },
  }
}

// "Assigned Projects" tab shows delivery cards for construction (not a project table) —
// scoped to the leads this employee has a task on, since Delivery has no assignedTo of
// its own. Reuses the exact card shape the construction panel itself renders.
const getConstructionDetail = async (employee) => {
  const taskLeadIds = await Task.distinct('leadId', { assignedTo: employee._id })

  const [tasksTotal, tasksDone, tasksInProgress, deliveriesRaw, deliveriesHandled, invoicesRaised] =
    await Promise.all([
      Task.countDocuments({ assignedTo: employee._id }),
      Task.countDocuments({ assignedTo: employee._id, status: 'done' }),
      Task.countDocuments({ assignedTo: employee._id, status: 'in_progress' }),
      Delivery.find({ leadId: { $in: taskLeadIds } })
        .populate({ path: 'leadId', select: 'projectName jobId location' })
        .sort({ updatedAt: -1 })
        .limit(20)
        .lean(),
      Delivery.countDocuments({ 'statusHistory.changedBy': employee._id }),
      Invoice.countDocuments({ createdBy: employee._id }),
    ])

  const assignedDeliveries = await Promise.all(deliveriesRaw.map(buildDeliveryCard))

  return {
    section: 'construction',
    assignedDeliveries,
    stats: {
      totalProjects: taskLeadIds.length,
      tasksTotal,
      tasksDone,
      tasksInProgress,
      tasksCompletionRate: tasksTotal > 0 ? Math.round((tasksDone / tasksTotal) * 100) : 0,
      deliveriesHandled,
      invoicesRaised,
    },
  }
}

// "Assigned Projects" tab is a project table for plant (Project Name / Customer /
// Buildings / Status / Project Value) — scoped to leads reachable via this employee's
// assigned PO orders. Performance mirrors the Drawings + BOM screens plant actually works in.
const getPlantDetail = async (employee) => {
  const poLeadIds = await POOrder.distinct('leadId', { assignedTo: employee._id })

  const [assignedProjects, drawingsUploaded, drawingsApproved, bomPending, bomApproved, bomRejected] =
    await Promise.all([
      buildAssignedProjectsTable(poLeadIds),
      DrawingDocument.countDocuments({ uploadedBy: employee._id }),
      DrawingDocument.countDocuments({ uploadedBy: employee._id, status: 'approved' }),
      BOMJob.countDocuments({ uploadedBy: employee._id, status: { $in: ['queued', 'processing'] } }),
      BOMJob.countDocuments({ uploadedBy: employee._id, status: 'completed' }),
      BOMJob.countDocuments({ uploadedBy: employee._id, status: 'failed' }),
    ])

  return {
    section: 'plant',
    assignedProjects,
    stats: {
      totalProjects: poLeadIds.length,
      drawingsUploaded,
      drawingApprovalRate: drawingsUploaded > 0 ? Math.round((drawingsApproved / drawingsUploaded) * 100) : 0,
      bomSubmissionPending: bomPending,
      bomSubmissionApproved: bomApproved,
      bomSubmissionRejected: bomRejected,
    },
  }
}

const getAccountDetail = async (employee) => {
  const [invoicesCreated, invoicesMarkedPaid, recentInvoices, revenueCollectedAgg] = await Promise.all([
    Invoice.countDocuments({ createdBy: employee._id }),
    Invoice.countDocuments({ paidBy: employee._id }),
    Invoice.find({ paidBy: employee._id }).sort({ updatedAt: -1 }).limit(20).lean(),
    Invoice.aggregate([
      { $match: { paidBy: employee._id, status: 'paid' } },
      { $group: { _id: null, total: { $sum: '$totalAmount' } } },
    ]),
  ])

  return {
    section: 'account',
    recentInvoices,
    stats: {
      invoicesCreated,
      invoicesMarkedPaid,
      revenueCollected: revenueCollectedAgg[0]?.total || 0,
    },
  }
}

exports.getEmployeeProfile = asyncHandler(async (req, res) => {
  const { userId } = req.params

  const employee = await User.findOne({ _id: userId, ...EMPLOYEE_BASE_FILTER }).select('-password').lean()
  if (!employee) return notFound(res, 'Employee not found')

  const profile = await buildEmployeeProfile(employee, req.query)
  return success(res, profile)
})

exports.getEmployeeDetail = asyncHandler(async (req, res) => {
  const { userId } = req.params

  const employee = await User.findOne({ _id: userId, ...EMPLOYEE_BASE_FILTER }).select('-password').lean()
  if (!employee) return notFound(res, 'Employee not found')

  const roleDetail =
    employee.role === 'sales' ? await getSalesDetail(employee) :
    employee.role === 'construction' ? await getConstructionDetail(employee) :
    employee.role === 'plant' ? await getPlantDetail(employee) :
    employee.role === 'account' ? await getAccountDetail(employee) :
    { section: 'admin', stats: {} } // admin has no operational pipeline of its own

  return success(res, { employee, ...roleDetail })
})

exports.updateEmployee = asyncHandler(async (req, res) => {
  const { userId } = req.params
  const { name, email, phone, isActive, department, permissions } = req.body
  const roleInputGiven = req.body.role !== undefined || req.body.roleRef !== undefined
  const resolvedRole = roleInputGiven ? await resolveEmployeeRole({ role: req.body.role, roleRef: req.body.roleRef }) : {}
  if (resolvedRole.error) return badRequest(res, resolvedRole.error)
  const role = resolvedRole.role

  const employee = await User.findOne({ _id: userId, ...EMPLOYEE_BASE_FILTER })
  if (!employee) return notFound(res, 'Employee not found')
  const nextRole = role !== undefined ? String(role).toLowerCase() : undefined
  const normalizedIsActive = isActive !== undefined ? toBoolean(isActive, employee.isActive) : undefined
  if (employee.role === 'admin' || nextRole === 'admin') {
    const requester = await requireMainAdminForAdminMutation(req, res)
    if (!requester) return
    if (employee.isMainAdmin && nextRole && nextRole !== 'admin') {
      return badRequest(res, 'Main admin role cannot be changed')
    }
    if (employee.isMainAdmin && normalizedIsActive === false) {
      return badRequest(res, 'Main admin cannot be deactivated')
    }
  }

  // Moving a sales/plant user out of their panel (or deactivating them) would orphan
  // their leads / POs, the same way deleting them would (Gap 7).
  const ownershipBlock = await ownershipBlockReason(employee, { role, isActive: normalizedIsActive })
  if (ownershipBlock) return badRequest(res, `Cannot change role or deactivate — ${ownershipBlock}`)

  const prevRole = employee.role
  const prevActive = employee.isActive
  const prevEmail = String(employee.email || '').toLowerCase().trim()

  let nextEmail = undefined
  if (email !== undefined) {
    nextEmail = String(email || '').toLowerCase().trim()
    if (!nextEmail) return badRequest(res, 'Email is required')
    if (nextEmail !== prevEmail) {
      const duplicate = await User.findOne({ email: nextEmail, _id: { $ne: employee._id } }).select('_id')
      if (duplicate) return badRequest(res, 'Email already in use')
    }
  }

  if (name !== undefined)       employee.name       = name
  if (nextEmail !== undefined)  employee.email      = nextEmail
  if (phone !== undefined)      employee.phone      = phone
  if (role !== undefined)       employee.role       = role
  if (roleInputGiven)           employee.roleRef    = resolvedRole.roleRef || null
  if (normalizedIsActive !== undefined) employee.isActive = normalizedIsActive
  if (department !== undefined) employee.department = department
  if (permissions !== undefined) employee.permissions = permissions

  let credentialsEmailSent = true
  let credentialsEmailWarning = null
  if (nextEmail !== undefined && nextEmail !== prevEmail) {
    const tempPassword =
      Math.random().toString(36).slice(-6) +
      Math.random().toString(36).slice(-4).toUpperCase()
    employee.password = await bcrypt.hash(tempPassword, 12)
    employee.passwordChangedAt = new Date()

    try {
      const emailSendResult = await Promise.race([
        mailer
          .sendEmployeeCredentials({
            toEmail: nextEmail,
            name: employee.name,
            role: employee.role,
            tempPassword,
          })
          .then(() => ({ ok: true }))
          .catch((err) => ({ ok: false, err })),
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ ok: false, err: new Error('Updated credentials email timed out') }),
            EMAIL_SEND_TIMEOUT_MS
          )
        ),
      ])

      if (!emailSendResult?.ok) {
        credentialsEmailSent = false
        credentialsEmailWarning = emailSendResult?.err?.message || 'Failed to send updated credentials email'
        console.error('[Employee] updated credentials email failed:', credentialsEmailWarning)
      }
    } catch (err) {
      credentialsEmailSent = false
      credentialsEmailWarning = err.message || 'Failed to send updated credentials email'
      console.error('[Employee] updated credentials email failed:', credentialsEmailWarning)
    }
  }

  await employee.save()

  // Rebuild tracker if sales-relevant fields changed
  const salesRelevantChange =
    (role !== undefined && role !== prevRole) ||
    (normalizedIsActive !== undefined && normalizedIsActive !== prevActive)

  if (salesRelevantChange) await roundRobinService.rebuildTracker()

  await auditService.log({
    type: 'user',
    action: AUDIT_ACTIONS.USER_UPDATED,
    performedBy: req.user._id,
    metadata: {
      userId,
      changes: { name, email: nextEmail, phone, role, isActive: employee.isActive },
      credentialsEmailSent,
      credentialsEmailWarning,
    },
  })

  const [employeeOut] = await attachRoleDisplay([employee.toObject()])
  delete employeeOut.password
  return success(
    res,
    { employee: employeeOut, credentialsEmailSent, credentialsEmailWarning },
    credentialsEmailSent
      ? 'Employee updated successfully'
      : 'Employee updated, but updated credentials email could not be sent'
  )
})

exports.getEmployeeAssignedLeads = asyncHandler(async (req, res) => {
  const { userId } = req.params
  const { page = 1, limit = 20 } = req.query

  const employee = await User.findOne({ _id: userId, ...EMPLOYEE_BASE_FILTER }).select('_id name email role isActive').lean()
  if (!employee) return notFound(res, 'Employee not found')

  const dateFilter = buildDateFilter(req.query)
  const filter = { assignedSales: userId, ...dateFilter }

  const parsedPage = Math.max(parseInt(page, 10) || 1, 1)
  const parsedLimit = Math.max(parseInt(limit, 10) || 20, 1)
  const skip = (parsedPage - 1) * parsedLimit

  const [leads, total] = await Promise.all([
    Lead.find(filter)
      .populate({ path: 'customerId', select: 'firstName lastName email customerId' })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parsedLimit)
      .lean(),
    Lead.countDocuments(filter),
  ])

  const rows = leads.map((lead) => {
    const jobId = lead.jobId || ''
    return {
      clientName: lead.customerId?.firstName || '',
      jobId,
      projectId: jobId,
      location: lead.location || '',
      status: lead.lifecycleStatus,
      quoteValue: lead.quoteValue ?? 0,
      lead: enrichLeadDocument(lead),
    }
  })

  return success(res, {
    employee,
    leads: rows,
    total,
    page: parsedPage,
    limit: parsedLimit,
  })
})

exports.getEmployeeTimeline = asyncHandler(async (req, res) => {
  const { userId } = req.params
  const dateFilter = buildDateFilter(req.query, 'createdAt')

  const employee = await User.findOne({ _id: userId, ...EMPLOYEE_BASE_FILTER }).lean()
  if (!employee) return notFound(res, 'Employee not found')

  // AuditLog.performedBy is this employee — shows everything they did
  const AuditLog = require('../../models/AuditLog')

  const timeline = await AuditLog.find({
    performedBy: userId,
    ...dateFilter,
  })
    .populate({ path: 'leadId', select: 'projectName jobId' })
    .populate({ path: 'customerId', select: 'firstName email customerId' })
    .sort({ createdAt: -1 })
    .lean()

  const entries = timeline.map((log) => ({
    ...log,
    displayMessage: formatLog(log),
  }))

  return success(res, { employee, timeline: entries })
})

exports.toggleStatus = asyncHandler(async (req, res) => {
  const employee = await User.findOne({ _id: req.params.userId, ...EMPLOYEE_BASE_FILTER })
  if (!employee) return notFound(res, 'Employee not found')

  // Same orphan guard as update/delete: deactivating a plant user with assigned POs
  // hides those projects from every remaining plant dashboard.
  if (employee.isActive) {
    const blocked = await ownershipBlockReason(employee, { isActive: false })
    if (blocked) return badRequest(res, `Cannot deactivate — ${blocked}`)
  }

  employee.isActive = !employee.isActive
  await employee.save()
  if (!employee.isActive) kickStaffSession(employee._id)

  if (employee.role === 'sales') await roundRobinService.rebuildTracker()

  return success(res, { employee }, `Employee marked ${employee.isActive ? 'active' : 'inactive'}`)
})

exports.deleteEmployee = asyncHandler(async (req, res) => {
  const { userId } = req.params

  const employee = await User.findOne({ _id: userId, ...EMPLOYEE_BASE_FILTER })
  if (!employee) return notFound(res, 'Employee not found')

  const blocked = await ownershipBlockReason(employee, { deleting: true })
  if (blocked) return badRequest(res, `Cannot delete — ${blocked}`)

  await User.findByIdAndDelete(userId)
  kickStaffSession(userId)

  if (employee.role === 'sales') await roundRobinService.rebuildTracker()

  await auditService.log({
    type: 'user',
    action: AUDIT_ACTIONS.USER_DELETED,
    performedBy: req.user._id,
    metadata: { userId, name: employee.name, email: employee.email, role: employee.role },
  })

  return success(res, {}, 'Employee deleted')
})

exports.resetPassword = asyncHandler(async (req, res) => {
  const employee = await User.findOne({ _id: req.params.userId, ...EMPLOYEE_BASE_FILTER })
  if (!employee) return notFound(res, 'Employee not found')
  if (!employee.isActive) return badRequest(res, 'Cannot reset password for inactive employee')

  const tempPassword = Math.random().toString(36).slice(-6) +
    Math.random().toString(36).slice(-4).toUpperCase()
  employee.password = await bcrypt.hash(tempPassword, 12)
  employee.passwordChangedAt = new Date()
  await employee.save()
  kickStaffSession(employee._id)

  await auditService.log({
    type: 'user',
    action: AUDIT_ACTIONS.USER_PASSWORD_RESET,
    performedBy: req.user._id,
    metadata: {
      userId: String(employee._id),
      email: employee.email,
      role: employee.role,
      source: 'admin_employee_reset_auto',
    },
  })

  let credentialsEmailSent = true
  let credentialsEmailWarning = null
  try {
    await mailer.sendEmployeeCredentials({
      toEmail: employee.email, name: employee.name, role: employee.role, tempPassword
    })
  } catch (err) {
    credentialsEmailSent = false
    credentialsEmailWarning = err.message || 'Failed to send credentials email'
    console.error('[Employee] reset credentials email failed:', credentialsEmailWarning)
  }

  return success(
    res,
    { credentialsEmailSent, credentialsEmailWarning },
    credentialsEmailSent
      ? 'New credentials sent to employee email'
      : 'Password reset complete, but credentials email could not be sent'
  )
})

exports.updateEmployeePassword = asyncHandler(async (req, res) => {
  const { newPassword } = req.body
  const employee = await User.findOne({ _id: req.params.userId, ...EMPLOYEE_BASE_FILTER })
  if (!employee) return notFound(res, 'Employee not found')
  if (!employee.isActive) return badRequest(res, 'Cannot update password for inactive employee')

  if (!mailer.isEmailConfigured()) {
    return badRequest(res, 'Email service is not configured. Set SENDGRID_API_KEY.')
  }

  employee.password = await bcrypt.hash(newPassword, 12)
  employee.passwordChangedAt = new Date()
  employee.resetOtp = null
  employee.resetOtpExpiry = null
  employee.resetOtpVerified = false
  await employee.save()
  kickStaffSession(employee._id)

  await auditService.log({
    type: 'user',
    action: AUDIT_ACTIONS.USER_PASSWORD_RESET,
    performedBy: req.user._id,
    metadata: {
      userId: String(employee._id),
      email: employee.email,
      role: employee.role,
      source: 'admin_employee_password_update',
    },
  })

  let passwordEmailSent = true
  let passwordEmailWarning = null
  try {
    await mailer.sendEmployeePasswordUpdated({
      toEmail: employee.email,
      name: employee.name,
      role: employee.role,
      newPassword,
    })
  } catch (err) {
    passwordEmailSent = false
    passwordEmailWarning = err.message || 'Failed to send password update email'
    console.error('[Employee] password update email failed:', passwordEmailWarning)
  }

  return success(
    res,
    {
      userId: employee._id,
      email: employee.email,
      passwordEmailSent,
      passwordEmailWarning,
    },
    passwordEmailSent
      ? 'Employee password updated and emailed successfully'
      : 'Password updated, but notification email could not be sent'
  )
})
