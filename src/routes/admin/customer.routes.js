const router = require('express').Router()
const { body, param, query } = require('express-validator')
const ctrl = require('../../controllers/admin/customer.controller')
const leadCtrl = require('../../controllers/admin/lead.controller')
const agreementCtrl = require('../../controllers/common/agreement.controller')
const validate = require('../../middleware/validate')
const { projectFieldValidators, leadCreateFieldValidators } = require('../../utils/leadCreateValidators')
const { businessUnitQueryValidator } = require('../../utils/businessUnit')
const { CUSTOMER_DOCUMENT_CATEGORIES } = require('../../config/constants')
const customerDocCtrl = require('../../controllers/common/customerDocument.controller')
const invoiceCtrl = require('../../controllers/common/invoice.controller')
const assertInvoiceMatchesProjectParams = require('../../middleware/assertInvoiceProjectParams')

const paymentProofRejectValidators = [
  body('reviewNotes').optional().isString(),
  body('notes').optional().isString(),
  body('note').optional().isString(),
]

// ── Static routes BEFORE /:customerId ─────────────────────────────────────────
router.get('/stats', ctrl.getCustomerStats)
router.get(
  '/lookup',
  [query('search').optional().isString(), query('limit').optional().isInt({ min: 1, max: 50 })],
  validate,
  ctrl.lookupCustomers
)

router.get(
  '/projects',
  [
    query('scope').optional().isIn(['total', 'active', 'completed', 'not-assigned']),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
    query('startDate').optional().isISO8601(),
    query('endDate').optional().isISO8601(),
  ],
  validate,
  ctrl.getAdminProjectList
)

router.get(
  '/',
  [
    query('scope').optional().isIn(['total', 'active']),
    query('isActive').optional().isIn(['true', 'false']),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
    query('startDate').optional().isISO8601(),
    query('endDate').optional().isISO8601(),
  ],
  validate,
  ctrl.getAllCustomers
)

router.post('/',
  [
    body('firstName').notEmpty().trim(),
    body('email').optional({ values: 'falsy' }).isEmail().withMessage('email must be a valid email'),
    body('phone').optional({ values: 'falsy' }).trim(),
    body('countryCode').optional({ values: 'falsy' }).trim(),
    ...projectFieldValidators,
    body('assignedSales').optional().isMongoId(),
  ],
  validate,
  ctrl.createCustomerWithLead
)

router.post('/basic',
  [
    body('firstName').notEmpty().trim(),
    body('email').optional({ values: 'falsy' }).isEmail().withMessage('email must be a valid email'),
    body('phone').optional({ values: 'falsy' }).trim(),
    body('countryCode').optional({ values: 'falsy' }).trim(),
  ],
  validate,
  ctrl.createCustomerBasic
)

// ── Parameterised routes ───────────────────────────────────────────────────────
router.put('/:customerId',
  [
    body('firstName').optional().notEmpty().trim(),
    body('lastName').optional().trim(),
    body('email').optional({ values: 'falsy' }).isEmail().withMessage('email must be a valid email'),
    body('phone').optional({ values: 'falsy' }).trim(),
    body('countryCode').optional().trim(),
  ],
  validate,
  ctrl.updateCustomer
)

router.patch('/:customerId/deactivate', ctrl.deactivateCustomer)

router.get('/:customerId/invoices', ctrl.getCustomerInvoices)

router.get('/:customerId/documents', customerDocCtrl.listCustomerDocuments)
router.post(
  '/:customerId/documents',
  [
    body('name').notEmpty().trim(),
    body('fileUrl').notEmpty().trim(),
    body('fileType').optional().isString().trim(),
    body('fileSize').optional().isNumeric(),
    body('category').optional().isIn(CUSTOMER_DOCUMENT_CATEGORIES),
    body('notes').optional().isString().trim(),
  ],
  validate,
  customerDocCtrl.addCustomerDocument
)
router.delete('/:customerId/documents/:docId', customerDocCtrl.deleteCustomerDocument)

router.get('/:customerId', ctrl.getCustomerDetail)

const projectInvoiceValidators = [
  param('customerId').isMongoId(),
  param('leadId').isMongoId(),
]

router.get(
  '/:customerId/projects/:leadId/invoices/stats',
  projectInvoiceValidators,
  validate,
  ctrl.getProjectInvoiceStats
)
router.get(
  '/:customerId/projects/:leadId/invoices',
  [
    ...projectInvoiceValidators,
    query('status').optional().isIn(['draft', 'sent', 'paid', 'overdue', 'cancelled']),
    query('startDate').optional().isISO8601(),
    query('endDate').optional().isISO8601(),
  ],
  validate,
  ctrl.getProjectInvoices
)

const projectInvoiceIdValidators = [
  ...projectInvoiceValidators,
  param('invoiceId').isMongoId(),
]

router.put(
  '/:customerId/projects/:leadId/invoices/:invoiceId/payment-proof/verify',
  projectInvoiceIdValidators,
  validate,
  assertInvoiceMatchesProjectParams,
  invoiceCtrl.verifyPaymentProof
)
router.post(
  '/:customerId/projects/:leadId/invoices/:invoiceId/payment-proof/verify',
  projectInvoiceIdValidators,
  validate,
  assertInvoiceMatchesProjectParams,
  invoiceCtrl.verifyPaymentProof
)
router.put(
  '/:customerId/projects/:leadId/invoices/:invoiceId/payment-proof/approve',
  projectInvoiceIdValidators,
  validate,
  assertInvoiceMatchesProjectParams,
  invoiceCtrl.verifyPaymentProof
)
router.post(
  '/:customerId/projects/:leadId/invoices/:invoiceId/payment-proof/approve',
  projectInvoiceIdValidators,
  validate,
  assertInvoiceMatchesProjectParams,
  invoiceCtrl.verifyPaymentProof
)
router.put(
  '/:customerId/projects/:leadId/invoices/:invoiceId/payment-proof/reject',
  [...projectInvoiceIdValidators, ...paymentProofRejectValidators],
  validate,
  assertInvoiceMatchesProjectParams,
  invoiceCtrl.rejectPaymentProof
)
router.post(
  '/:customerId/projects/:leadId/invoices/:invoiceId/payment-proof/reject',
  [...projectInvoiceIdValidators, ...paymentProofRejectValidators],
  validate,
  assertInvoiceMatchesProjectParams,
  invoiceCtrl.rejectPaymentProof
)

router.get('/:customerId/projects', [businessUnitQueryValidator()], validate, ctrl.getCustomerProjects)
router.get('/:customerId/projects/:leadId/agreement', agreementCtrl.getProjectAgreement)
router.get('/:customerId/projects/:leadId', ctrl.getCustomerProject)

router.post('/:customerId/leads',
  [
    ...projectFieldValidators,
    body('assignedSales').optional().isMongoId(),
  ],
  validate,
  leadCtrl.createProjectForCustomer
)

module.exports = router
