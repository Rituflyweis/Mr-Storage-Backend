const router = require('express').Router()
const verifyToken = require('../../middleware/auth')
const roleGuard = require('../../middleware/roleGuard')

router.use(verifyToken, roleGuard(['construction', 'admin']))

const dashCtrl = require('../../controllers/construction/dashboard.controller')
const projectCtrl = require('../../controllers/construction/project.controller')
const drawingCtrl = require('../../controllers/construction/drawing.controller')
const taskCtrl = require('../../controllers/construction/task.controller')
const deliveryCtrl = require('../../controllers/construction/delivery.controller')
const bundleCtrl = require('../../controllers/construction/bundle.controller')
const materialRequestCtrl = require('../../controllers/construction/materialRequest.controller')
const logisticsNavCtrl = require('../../controllers/construction/logisticsNav.controller')

// Chat — same controller as the admin chat panel (no admin-specific logic in it), just exposed
// under the construction-role-accessible router so the mobile app's chat screens work.
router.use('/chat', require('../admin/chat.routes'))

const validate = require('../../middleware/validate')
const { body, param } = require('express-validator')
const { deliveryStaffFieldsValidators } = require('../../validators/deliveryStaffFields.validators')
const { businessUnitQueryValidator } = require('../../utils/businessUnit')
const businessUnitQuery = [businessUnitQueryValidator(), validate]
// Dashboard
router.get('/dashboard', businessUnitQuery, dashCtrl.getDashboard)
router.get('/dashboard/export', businessUnitQuery, dashCtrl.exportDashboard)
router.get('/dashboard/filters', dashCtrl.getDashboardFilters)
router.get('/timeline/overall', businessUnitQuery, dashCtrl.getTimelineOverall)

// Projects & Calendar (static routes before param routes)
router.get('/projects', businessUnitQuery, projectCtrl.getProjects)
router.get('/projects/calendar', businessUnitQuery, projectCtrl.getProjectCalendar)
router.get(
  '/projects/:leadId/delivery',
  [param('leadId').isMongoId(), validate],
  deliveryCtrl.getProjectFinalDelivery
)
router.use('/customers', require('../common/customerDocumentsRead.routes'))
router.use('/projects', require('./projectManufacturing.routes'))
router.get('/projects/:leadId/phases', taskCtrl.getProjectPhases)
router.get('/projects/:leadId/timeline', taskCtrl.getProjectTimeline)
router.get('/projects/:leadId/timeline-tasks', taskCtrl.getProjectTimelineTasks)
router.get('/projects/:leadId/progress', taskCtrl.getProjectProgress)
router.post('/projects/:leadId/milestones', taskCtrl.createMilestone)
router.get('/projects/:leadId', projectCtrl.getProjectDetail)

// Drawings & Attachments (construction site workflow — Lead.documents)
router.get('/drawings', drawingCtrl.getDrawings)
router.get('/drawings/:leadId', drawingCtrl.getProjectDrawings)
router.post('/drawings/:leadId', drawingCtrl.uploadDrawing)
router.put('/drawings/:leadId/documents/:docId/review', drawingCtrl.reviewDrawing)

// Photos & Videos (Lead.documents type photo|video)
const mediaCtrl = require('../../controllers/common/leadMedia.controller')
router.get('/media', mediaCtrl.listMediaProjects)
router.get('/media/:leadId', mediaCtrl.getLeadMedia)
router.post('/media/:leadId', mediaCtrl.uploadLeadMedia)

// Tasks
router.get('/tasks/stats', taskCtrl.getTaskStats)
router.get('/tasks', taskCtrl.getTasks)
router.post('/tasks', taskCtrl.createTask)
router.get('/tasks/:taskId', taskCtrl.getTaskById)
router.put('/tasks/:taskId/complete', taskCtrl.completeTask)
router.put('/tasks/:taskId', taskCtrl.updateTask)
router.delete('/tasks/:taskId', taskCtrl.deleteTask)

// Milestones
router.put('/milestones/:milestoneId', taskCtrl.updateMilestone)

// Project Steps (customer-facing Project Tracking tab detail)
router.put('/projects/:leadId/steps/:stepKey', taskCtrl.updateProjectStep)
router.post('/projects/:leadId/steps/:stepKey/attachments', taskCtrl.addProjectStepAttachment)

// Work Log
router.get('/work-logs', taskCtrl.getWorkLogs)
router.post('/work-logs', taskCtrl.createWorkLog)

// Material Requests
const mismatchOrderCtrl = require('../../controllers/plant/mismatchOrder.controller')

router.get('/mismatch-orders', mismatchOrderCtrl.listAllMismatchOrders)
router.get('/material-requests', materialRequestCtrl.getMaterialRequests)
router.get('/material-requests/filters', materialRequestCtrl.getMaterialRequestFilters)
router.get('/material-requests/export/csv', materialRequestCtrl.exportMaterialRequests)
router.get('/material-requests/export/excel', materialRequestCtrl.exportMaterialRequests)
router.get('/material-requests/export', materialRequestCtrl.exportMaterialRequests)
router.post('/material-requests', materialRequestCtrl.createMaterialRequest)
router.get('/material-requests/:requestId', materialRequestCtrl.getMaterialRequest)
router.put('/material-requests/:requestId/status', materialRequestCtrl.updateMaterialRequestStatus)
router.post('/material-requests/:requestId/quotations', materialRequestCtrl.createOrderQuotation)
router.post('/material-requests/:requestId/items/:itemId/deliver', materialRequestCtrl.markOrderItemDelivered)

// PM / installer directory — same handlers as plant (shared `DeliveryStaffContactDirectory`)
router.use('/delivery-staff-contacts', require('../plant/deliveryStaffContact.routes'))

// Delivery Tracking (static routes before param routes)
router.post('/deliveries/scan-bundle', deliveryCtrl.scanBundle)
const constructionDeliveryWriteValidators = [
  body('title').optional().isString().trim(),
  body('sectionLocation').optional().isString().trim(),
  body('deliveryDate').optional().isISO8601(),
  body('description').optional().isString().trim(),
  body('notes').optional().isString().trim(),
  body('attachments').optional().isArray(),
  ...deliveryStaffFieldsValidators,
]

router.post(
  '/deliveries',
  [
    body('leadId').isMongoId(),
    body('deliveryDate').notEmpty(),
    ...constructionDeliveryWriteValidators,
  ],
  validate,
  deliveryCtrl.createDelivery
)
router.patch(
  '/deliveries/:deliveryId',
  [param('deliveryId').isMongoId(), ...constructionDeliveryWriteValidators],
  validate,
  deliveryCtrl.updateDelivery
)
router.get('/deliveries/filters', deliveryCtrl.getDeliveryFilters)
router.get('/deliveries/export', deliveryCtrl.exportDeliveries)
router.get('/deliveries', deliveryCtrl.getDeliveries)
router.get('/deliveries/:deliveryId', deliveryCtrl.getDelivery)
router.post('/deliveries/:deliveryId/mark-received', deliveryCtrl.markReceived)
router.post('/deliveries/:deliveryId/mark-partial', deliveryCtrl.markPartialReceived)
router.put('/deliveries/:deliveryId/site-contact', deliveryCtrl.updateSiteContact)
router.get('/deliveries/:deliveryId/download/packing-list', deliveryCtrl.downloadDeliveryPackingList)
router.get('/deliveries/:deliveryId/download/bill-of-lading', deliveryCtrl.downloadDeliveryBillOfLading)

// Logistics navigation — shared 3-step flow (projects → loads → bundles) for packing lists, labels, bundle scan
router.get('/logistics/projects', logisticsNavCtrl.getLogisticsProjects)
router.get('/logistics/projects/:leadId/loads', logisticsNavCtrl.getLogisticsProjectLoads)
router.get('/logistics/loads/:packingListId/bundles', logisticsNavCtrl.getLogisticsLoadBundles)
router.get('/packing-lists/projects', logisticsNavCtrl.getLogisticsProjects)
router.get('/packing-lists/projects/:leadId/loads', logisticsNavCtrl.getLogisticsProjectLoads)
router.get('/packing-lists/loads/:packingListId/bundles', logisticsNavCtrl.getLogisticsLoadBundles)
router.get('/labels/projects', logisticsNavCtrl.getLogisticsProjects)
router.get('/labels/projects/:leadId/loads', logisticsNavCtrl.getLogisticsProjectLoads)
router.get('/labels/loads/:packingListId/bundles', logisticsNavCtrl.getLogisticsLoadBundles)
router.get('/bundle-scan/projects', logisticsNavCtrl.getLogisticsProjects)
router.get('/bundle-scan/projects/:leadId/loads', logisticsNavCtrl.getLogisticsProjectLoads)
router.get('/bundle-scan/loads/:packingListId/bundles', logisticsNavCtrl.getLogisticsLoadBundles)

// Label Printing
router.get('/labels', bundleCtrl.getBundleLabels)
router.get('/labels/export', bundleCtrl.exportBundleLabels)
router.post('/labels/print', bundleCtrl.printBundleLabels)

// Bundle Scan
router.get('/bundle-scan', bundleCtrl.getBundleScanHistory)
router.get('/bundle-scan/export', bundleCtrl.exportBundleScan)
router.post('/bundle-scan/scan', deliveryCtrl.scanBundle)

// Bundles (detail & actions)
router.get('/bundles/:bundleId', bundleCtrl.getBundleDetail)
router.post('/bundles/:bundleId/verify', bundleCtrl.verifyBundle)
router.post('/bundles/:bundleId/mark-staged', bundleCtrl.markBundleStaged)
router.post('/bundles/:bundleId/mark-loaded', bundleCtrl.markBundleLoaded)
router.post('/bundles/:bundleId/report-mismatch', bundleCtrl.reportBundleMismatch)
router.post('/bundles/:bundleId/reprint-label', bundleCtrl.reprintBundleLabel)

// Packing Lists (static routes before param routes)
router.get('/packing-lists', bundleCtrl.getPackingLists)
router.get('/packing-lists/export', bundleCtrl.exportPackingListsExcel)
router.get('/packing-lists/:packingListId', bundleCtrl.getPackingListDetail)
router.get('/packing-lists/:packingListId/download-pdf', bundleCtrl.downloadPackingListPdf)
router.post('/packing-lists/:packingListId/mark-ready', bundleCtrl.markPackingListReady)
router.post('/packing-lists/:packingListId/mark-loading', bundleCtrl.markPackingListLoading)
router.post('/packing-lists/:packingListId/mark-dispatch', bundleCtrl.markPackingListDispatch)

// Dispatch Verification
router.get('/dispatch-verification', bundleCtrl.getDispatchVerification)
router.get('/dispatch-verification/export', bundleCtrl.exportDispatchVerification)
router.get('/dispatch-verification/:loadId', bundleCtrl.getDispatchVerificationDetail)
router.post('/dispatch-verification/:loadId/verify-load', bundleCtrl.verifyLoad)
router.post('/dispatch-verification/:loadId/confirm-dispatch', bundleCtrl.confirmDispatch)

module.exports = router
