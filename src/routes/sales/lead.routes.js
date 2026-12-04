const router = require('express').Router()
const { body, query, param } = require('express-validator')
const leadImportUpload = require('../../middleware/leadImportUpload')
const { LEAD_TEMPERATURES } = require('../../config/constants')
const ctrl = require('../../controllers/sales/lead.controller')
const chatCtrl = require('../../controllers/common/chatLifecycle.controller')
const leadContactCtrl = require('../../controllers/common/leadCustomerContact.controller')
const agreementCtrl = require('../../controllers/common/agreement.controller')
const mediaCtrl = require('../../controllers/common/leadMedia.controller')
const validate = require('../../middleware/validate')
const { leadCreateFieldValidators, leadEditFieldValidators } = require('../../utils/leadCreateValidators')

// ── Static routes BEFORE /:leadId ─────────────────────────────────────────────
router.get('/stats', ctrl.getLeadsStats)
router.get('/by-score',
  [
    query('startDate').optional().isISO8601(),
    query('endDate').optional().isISO8601(),
    query('temperature').optional().isIn(LEAD_TEMPERATURES),
    query('status').optional().isIn(LEAD_TEMPERATURES),
    query('search').optional().trim(),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 200 }),
    query('scoreRange').optional().isIn(['0_30', '30_50', '50_80', '80_100', 'custom', '50_70', '70_100']),
    query('scoreMin').optional().isFloat({ min: 0, max: 100 }),
    query('scoreMax').optional().isFloat({ min: 0, max: 100 }),
  ],
  validate,
  ctrl.getLeadsByScore
)
router.get('/scored', ctrl.getScoredLeads)
router.get('/escalated', ctrl.getEscalatedLeads)
router.get('/with-po',
  [
    query('poStatus').optional().isIn(['pending', 'approved', 'rejected']),
    query('search').optional().trim(),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
    query('startDate').optional().isISO8601(),
    query('endDate').optional().isISO8601(),
  ],
  validate,
  ctrl.getLeadsWithPo
)
router.get('/export', ctrl.exportLeads)
router.get('/export/excel', ctrl.exportLeadsExcel)
router.get('/archived',
  [
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 200 }),
  ],
  validate,
  ctrl.getArchivedLeads
)

router.post('/import', leadImportUpload, ctrl.importLeads)
router.get('/import/jobs/:jobId', ctrl.getLeadImportJobStatus)

router.get('/',
  [
    query('scoreRange').optional().isIn(['0_30', '30_50', '50_80', '80_100', 'custom', '50_70', '70_100']),
    query('scoreMin').optional().isFloat({ min: 0, max: 100 }),
    query('scoreMax').optional().isFloat({ min: 0, max: 100 }),
  ],
  validate,
  ctrl.getLeads,
)

router.post('/',
  [
    body('customerId').notEmpty().isMongoId(),
    ...leadCreateFieldValidators,
    body('notes').optional().trim(),
    body('leadStatus').optional().trim(),
  ],
  validate,
  ctrl.createLead
)

// ── Parameterised routes ───────────────────────────────────────────────────────
router.get('/:leadId/chat-status', chatCtrl.getChatStatus)
router.put('/:leadId/chat/end', chatCtrl.endChat)
router.put('/:leadId/chat/reopen', chatCtrl.reopenChat)
router.put(
  '/:leadId/ai-takeover',
  [param('leadId').isMongoId(), body('markHot').optional().isBoolean()],
  validate,
  chatCtrl.takeoverFromAi,
)
router.put(
  '/:leadId/customer-name',
  [
    param('leadId').isMongoId(),
    body('firstName').optional().notEmpty().trim(),
    body('lastName').optional().trim(),
  ],
  validate,
  leadContactCtrl.updateLeadCustomerName,
)

const callHistoryCtrl = require('../../controllers/common/callHistory.controller')
const leadTranscriptCtrl = require('../../controllers/common/leadTranscript.controller')
router.get('/:leadId/calls', callHistoryCtrl.listLeadCalls)
router.get(
  '/:leadId/transcripts',
  [
    param('leadId').isMongoId(),
    query('channel').optional().isIn(['all', 'chat', 'call', 'summary']),
  ],
  validate,
  leadTranscriptCtrl.getLeadTranscripts
)

router.get('/:leadId/agreement', agreementCtrl.getLeadAgreement)
router.use('/:leadId', require('../common/contractSigning.routes'))
router.get('/:leadId/detail', ctrl.getLeadDetail)
router.get('/:leadId/media',
  [query('type').optional().isIn(['photo', 'video'])],
  validate,
  mediaCtrl.getLeadMedia
)
router.post('/:leadId/media',
  [
    body('url').notEmpty(),
    body('name').notEmpty(),
    body('type').isIn(['photo', 'video']),
  ],
  validate,
  mediaCtrl.uploadLeadMedia
)
router.get('/:leadId/notes', ctrl.getLeadNotes)
router.post('/:leadId/notes',
  [body('note').notEmpty().trim()],
  validate,
  ctrl.createLeadNote
)
router.put('/:leadId/notes/:noteId',
  [body('note').notEmpty().trim()],
  validate,
  ctrl.updateLeadNote
)
router.delete('/:leadId/notes/:noteId', ctrl.deleteLeadNote)
router.get('/:leadId/documents',
  [query('type').optional().isIn(['drawing', 'approval', 'general', 'contract', 'photo', 'video', 'other'])],
  validate,
  ctrl.getLeadDocuments
)
router.use('/:leadId/structural-drawing', require('../common/structuralDrawing.routes'))
router.get('/:leadId/buildings', ctrl.getBuildings)

router.put('/:leadId/lifecycle',
  [body('lifecycleStatus').notEmpty()],
  validate,
  ctrl.updateLifecycle
)

router.put('/:leadId/temperature',
  [body('temperature').isIn(LEAD_TEMPERATURES)],
  validate,
  ctrl.updateLeadTemperature
)

router.put('/:leadId/archive',
  [body('reason').optional().trim()],
  validate,
  ctrl.archiveLead
)
router.put('/:leadId/unarchive', ctrl.unarchiveLead)

router.put('/:leadId', leadEditFieldValidators, validate, ctrl.editLead)

router.post('/:leadId/activity',
  [
    body('activityType').isIn(['call', 'email', 'meeting', 'note']),
    body('outcome').optional().isIn(['positive', 'neutral', 'negative', 'no_response']),
  ],
  validate,
  ctrl.logActivity
)

router.post('/:leadId/buildings',
  [body('numberOfBuildings').isInt({ min: 1 })],
  validate,
  ctrl.createBuildings
)

router.post('/:leadId/escalate',
  [body('note').notEmpty().trim()],
  validate,
  ctrl.escalateLead
)

router.post('/:leadId/po-order', ctrl.raisePOOrder)

module.exports = router
