const mongoose = require('mongoose')
const { computeChargedInvoiceTotals } = require('../utils/invoiceTotals.util')
const {
  INVOICE_STATUSES,
  INVOICE_VALUE_TYPES,
  PAYMENT_PROOF_STATUSES,
  PAYMENT_METHODS,
  INVOICE_TYPES,
  INVOICE_CATEGORIES,
  PAYABLE_WORKFLOW_STATUSES,
  PAYABLE_SOURCES,
  PAYABLE_COMMENT_AUTHOR_ROLES,
} = require('../config/constants')

const PaymentProofFileSchema = new mongoose.Schema(
  { url: { type: String, required: true }, name: { type: String, default: '' } },
  { _id: false }
)
const { computeInvoiceDueDate } = require('../utils/invoiceDueDate')

const LineItemSchema = new mongoose.Schema(
  {
    images:   { type: [String], default: [], validate: { validator: v => v.length <= 4, message: 'Max 4 images per line item' } },
    description: { type: String, default: '' },
    items:    { type: [String], default: [] },
    rate:     { type: Number, default: 0 },
    markup:   { type: Number, default: 0 },
    markupType: {
      type: String,
      enum: INVOICE_VALUE_TYPES,
      default: 'amount',
    },
    quantity: { type: Number, default: 1 },
    tax:      { type: Number, default: 0 },
    taxType: {
      type: String,
      enum: INVOICE_VALUE_TYPES,
      default: 'amount',
    },
    /** Rate after per-unit markup (display / email) */
    effectiveRate: { type: Number, default: 0 },
    /** Total markup dollars for this line (markup per unit × qty) */
    markupAmount: { type: Number, default: 0 },
    /** Computed tax dollars for this line */
    taxAmount: { type: Number, default: 0 },
    /** Line subtotal excluding tax: (effectiveRate × qty) */
    total:    { type: Number, default: 0 },
  },
  { _id: true }
)

const InvoiceApprovalHistorySchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ['not_submitted', 'pending_approval', 'approved', 'rejected', 'sent', 'cancelled'],
      required: true,
    },
    note: { type: String, default: '' },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    at: { type: Date, default: Date.now },
    revision: { type: Number, default: null },
  },
  { _id: false }
)

const PayableCommentSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true },
    authorRole: { type: String, enum: PAYABLE_COMMENT_AUTHOR_ROLES, required: true },
    authorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true }
)

const { StructuredAddressSchema } = require('./schemas/structuredAddress')

const InvoiceAddressSchema = new mongoose.Schema(
  {
    companyName: { type: String, default: '', trim: true },
    line1: { type: String, default: '', trim: true },
    line2: { type: String, default: '', trim: true },
    city: { type: String, default: '', trim: true },
    state: { type: String, default: '', trim: true },
    postalCode: { type: String, default: '', trim: true },
    country: { type: String, default: '', trim: true },
    lines: { type: [String], default: [] },
  },
  { _id: false }
)

const InvoiceBankDetailsSchema = new mongoose.Schema(
  {
    bankName: { type: String, default: '', trim: true },
    accountName: { type: String, default: '', trim: true },
    accountNumber: { type: String, default: '', trim: true },
    routingNumber: { type: String, default: '', trim: true },
    swiftCode: { type: String, default: '', trim: true },
    iban: { type: String, default: '', trim: true },
    branchAddress: { type: String, default: '', trim: true },
    paymentInstructions: { type: String, default: '', trim: true },
  },
  { _id: false }
)

const PayableWorkflowSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: PAYABLE_WORKFLOW_STATUSES,
      default: 'pending_admin_approval',
    },
    source: { type: String, enum: PAYABLE_SOURCES, default: 'admin_manual' },
    documentUrl: { type: String, default: '' },
    documentFileName: { type: String, default: '' },
    shipperRequestId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShipperRequest', default: null },
    freightBidId: { type: mongoose.Schema.Types.ObjectId, ref: 'FreightBid', default: null },
    deliveryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Delivery', default: null },
    adminReviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    adminReviewedAt: { type: Date, default: null },
    adminRejectionReason: { type: String, default: '', trim: true },
    accountPaymentUpdatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    accountPaymentUpdatedAt: { type: Date, default: null },
    comments: { type: [PayableCommentSchema], default: [] },
  },
  { _id: false }
)

const InvoiceApprovalSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ['not_submitted', 'pending_approval', 'approved', 'rejected'],
      default: 'not_submitted',
    },
    submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    submittedAt: { type: Date, default: null },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: '' },
    approvedRevision: { type: Number, default: null },
    history: { type: [InvoiceApprovalHistorySchema], default: [] },
  },
  { _id: false }
)

const InvoiceSchema = new mongoose.Schema(
  {
    leadId:            { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', required: true },
    // Only required for customer-billing invoices — vendor/freight_carrier invoices are money the
    // company owes out, not a customer receivable, so they have no customer on them.
    customerId:        { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    invoiceType:       { type: String, enum: INVOICE_TYPES, default: 'customer' },
    category:          { type: String, enum: INVOICE_CATEGORIES, default: null },
    vendorId:          { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', default: null },
    carrierId:         { type: mongoose.Schema.Types.ObjectId, ref: 'FreightCarrier', default: null },
    payeeName:         { type: String, default: '', trim: true },
    /** Figma misc invoice tab — Maintenance, Software, Security, etc. */
    serviceCategory:   { type: String, default: '', trim: true },
    quotationId:       { type: mongoose.Schema.Types.ObjectId, ref: 'Quotation', default: null },
    // Issuing company: 'SBD' Steel Building Depot (default) or 'SM' Storage Materials.
    companyBrand:      { type: String, enum: ['SBD', 'SM', null], default: null },
    createdBy:         { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    invoiceNumber:     { type: String, unique: true },
    description: { type: String, default: '' },
    date:              { type: Date, default: Date.now },
    paymentScheduleId: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentSchedule', default: null },
    // Links this invoice to a specific stage in a lead-level PaymentSchedule.
    // Null if invoice was not created against a payment schedule stage.
    paymentScheduleStageId: { type: mongoose.Schema.Types.ObjectId, default: null },
    daysToPay:         { type: Number, default: null },
    dueDate:           { type: Date, default: null },
    poNumber:          { type: String, default: '' },

    /** Seller / remitter address shown on invoice PDFs and detail screens */
    billingAddress:    { type: InvoiceAddressSchema, default: () => ({}) },
    /** Bill-to / payee address (customer or vendor/carrier) */
    recipientAddress:  { type: InvoiceAddressSchema, default: () => ({}) },
    /** Project install address used for sales tax jurisdiction */
    shipToAddress:     { type: StructuredAddressSchema, default: () => ({ country: 'US' }) },
    /** Wire / ACH instructions — editable per invoice */
    bankDetails:       { type: InvoiceBankDetailsSchema, default: () => ({}) },

    /**
     * Operational metadata for tax context (spec §3). These do NOT by themselves
     * decide taxability — the client/accountant determines contract treatment.
     */
    orderType: {
      type: String,
      enum: ['SUPPLY_ONLY', 'SUPPLY_AND_INSTALL', 'UNKNOWN'],
      default: 'UNKNOWN',
    },
    installationProvider: {
      type: String,
      enum: ['OWN_CREW', 'SUBCONTRACTOR', 'BOTH', 'UNKNOWN'],
      default: 'UNKNOWN',
    },
    /**
     * Customer exemption (spec §3). Never assume business customers are exempt —
     * applied to AvaTax only when isExempt AND (entityUseCode OR exemptionNo) is present.
     */
    exemption: {
      isExempt: { type: Boolean, default: false },
      entityUseCode: { type: String, default: '', trim: true }, // AvaTax customerUsageType, e.g. 'A','G'
      exemptionNo: { type: String, default: '', trim: true },
      certificateRef: { type: String, default: '', trim: true },
      reason: { type: String, default: '', trim: true },
    },

    lineItems:    { type: [LineItemSchema], default: [] },
    subtotal:     { type: Number, default: 0 },
    markupTotal:  { type: Number, default: 0 },
    tax:          { type: Number, default: 0 },
    /** Denormalized from AvaTax at commit (sent invoice). */
    taxableSales: { type: Number, default: 0 },
    taxCollected: { type: Number, default: 0 },
    avalara: {
      provider: { type: String, default: '' },
      transactionType: { type: String, default: '' },
      transactionCode: { type: String, default: '' },
      documentId: { type: String, default: '' },
      documentStatus: { type: String, default: '' },
      totalTaxable: { type: Number, default: 0 },
      totalTax: { type: Number, default: 0 },
      rate: { type: Number, default: 0 },
      /** True when tax is an estimate or used unapproved placeholder codes — never final (§5, §8). */
      testOnly: { type: Boolean, default: false },
      estimate: { type: Boolean, default: false },
      exemptionApplied: { type: Boolean, default: false },
      mappingVersion: { type: String, default: '' },
      warnings: { type: [String], default: [] },
      /** Frozen per-line tax codes for reconciliation (§6). */
      lineCodes: {
        type: [
          {
            number: String,
            taxCode: String,
            approved: Boolean,
            source: String,
            category: String,
            amount: Number,
          },
        ],
        default: [],
      },
      correlationId: { type: String, default: '' },
      lastError: { type: String, default: '' },
      lastCalculatedAt: { type: Date, default: null },
      committedAt: { type: Date, default: null },
      adjustedAt: { type: Date, default: null },
      voidedAt: { type: Date, default: null },
    },
    discount:     { type: Number, default: 0 },
    depositAmount:{ type: Number, default: 0 },
    totalAmount:  { type: Number, default: 0 },

    status:  { type: String, enum: INVOICE_STATUSES, default: 'draft' },
    sentAt:  { type: Date, default: null },
    sendMethod: { type: String, enum: ['platform', 'manual'], default: null },
    sentTo: { type: String, default: '' },
    sentCc: { type: [String], default: [] },
    sentMessage: { type: String, default: '' },
    revision: { type: Number, default: 1 },
    approval: { type: InvoiceApprovalSchema, default: () => ({}) },

    // Mark as paid — stores who did it and when
    paidBy:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    paidAt:  { type: Date, default: null },
    paymentMethod: { type: String, enum: PAYMENT_METHODS, default: null },

    // Customer-submitted payment receipt review — separate from `status`, since the invoice only
    // flips to 'paid' once admin/sales verifies the proof (see PAYMENT_PROOF_STATUSES).
    payableWorkflow: { type: PayableWorkflowSchema, default: null },

    paymentProof: {
      status:         { type: String, enum: PAYMENT_PROOF_STATUSES, default: 'none' },
      files:          { type: [PaymentProofFileSchema], default: [] },
      transactionId:  { type: String, default: '', trim: true },
      paymentDate:    { type: Date, default: null },
      amount:         { type: Number, default: null },
      notes:          { type: String, default: '', trim: true },
      submittedAt:    { type: Date, default: null },
      reviewedBy:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      reviewedAt:     { type: Date, default: null },
      reviewNotes:    { type: String, default: '', trim: true },
    },
  },
  { timestamps: true }
)

InvoiceSchema.index({ leadId: 1, createdAt: -1 })
InvoiceSchema.index({ customerId: 1 })
InvoiceSchema.index({ invoiceType: 1, 'payableWorkflow.status': 1 })
InvoiceSchema.index({ 'payableWorkflow.shipperRequestId': 1 }, { sparse: true })
InvoiceSchema.index({ 'payableWorkflow.freightBidId': 1 }, { sparse: true })

// Customer invoices without payment terms get the form's default (15 days, which the
// invoice document already shows), so every invoice has a due date and sorts correctly.
const DEFAULT_CUSTOMER_DAYS_TO_PAY = 15

InvoiceSchema.pre('save', function setDueDate(next) {
  if ((this.invoiceType || 'customer') === 'customer' && (this.daysToPay == null || Number.isNaN(Number(this.daysToPay)))) {
    this.daysToPay = DEFAULT_CUSTOMER_DAYS_TO_PAY
  }
  this.dueDate = computeInvoiceDueDate(this.date, this.daysToPay)
  next()
})

// Keep the stored total equal to the total the invoice shows (tax included) while unpaid,
// so Accounts cards, lists, P/L and exports read the same number as the invoice detail.
InvoiceSchema.pre('save', function syncChargedTotal(next) {
  if (this.status !== 'paid') {
    const { tax, totalAmount } = computeChargedInvoiceTotals(this)
    if (Number(this.tax || 0) !== Number(tax || 0)) this.tax = tax
    if (Number(this.totalAmount || 0) !== Number(totalAmount || 0)) this.totalAmount = totalAmount
  }
  next()
})

module.exports = mongoose.model('Invoice', InvoiceSchema)
