const mongoose = require("mongoose");
const Invoice = require("../../models/Invoice");
const Lead = require("../../models/Lead");
const Customer = require("../../models/Customer");
const Quotation = require("../../models/Quotation");
const { normalizeInvoiceBrand, getInvoiceCompany } = require("../../config/invoiceCompany");
const EstimateQuote = require("../../models/EstimateQuote");
const PaymentSchedule = require("../../models/PaymentSchedule");
const mailer = require("../../services/email/mailer");
const auditService = require("../../services/audit.service");
const notificationService = require("../../services/notification.service");
const generateInvoiceNumber = require("../../utils/generateInvoiceNumber");
const generatePONumber = require("../../utils/generatePONumber");
const {
  success,
  created,
  notFound,
  badRequest,
  forbidden,
  error,
} = require("../../utils/apiResponse");
const {
  findActiveEmailSendJob,
  queueEmailSendJob,
} = require("../../services/email/emailSendJob.service");
const asyncHandler = require("../../utils/asyncHandler");
const { buildDateFilter } = require("../../utils/dateRange");
const {
  isInvoiceOverdue,
  resolveInvoiceLeadIds,
  getScopedLeadIds,
} = require("../../utils/invoiceScope");
const { assertPlantProjectAccess } = require("../../utils/plantProjectAccess");
const { buildInstallAddressFromLead } = require("../../models/schemas/structuredAddress");
const taxOrchestrator = require("../../services/tax/taxOrchestrator.service");
const { shouldBlockOnTaxFailure } = require("../../config/taxEngine");
const {
  ensurePaymentScheduleFromEstimate,
} = require("../../services/paymentScheduleFromEstimate.service");
const {
  notifyAdminsApprovalRequest,
  notifySubmitterOutcome,
  notifyCustomer,
} = require("../../utils/staffRequestNotifications.util");

// Skip reasons that mean "tax genuinely could not be confirmed" and must block
// finalization when the active provider is Avalara (spec §9, §10).
const BLOCKING_TAX_SKIP_REASONS = new Set([
  "ship_from_incomplete",
  "unapproved_tax_codes",
  "tax_calc_skipped",
]);

/**
 * Commit invoice tax and decide whether finalization (send / mark-sent) may proceed.
 * Returns { ok: true } to proceed, or { blocked: true, message, correlationId, reason }
 * when tax must be confirmed but could not be. In local/legacy mode (shouldBlockOnTaxFailure
 * false) failures are logged and never block.
 */
const commitTaxForFinalization = async (invoiceId) => {
  try {
    const result = await taxOrchestrator.commitInvoiceTax(invoiceId);
    if (result?.skipped) {
      // Benign skips (not customer invoice, legacy/local provider) never block.
      if (
        shouldBlockOnTaxFailure() &&
        result.reason &&
        BLOCKING_TAX_SKIP_REASONS.has(result.reason)
      ) {
        return {
          blocked: true,
          reason: result.reason,
          message: result.error || "Tax could not be confirmed",
          warnings: result.warnings || [],
        };
      }
      return { ok: true, skipped: true };
    }
    return { ok: true };
  } catch (taxErr) {
    if (shouldBlockOnTaxFailure()) {
      return {
        blocked: true,
        reason: "tax_error",
        message: taxErr.message,
        correlationId: taxErr.correlationId || null,
      };
    }
    console.warn("[tax] commit (non-blocking):", taxErr.message);
    return { ok: true, nonBlockingError: true };
  }
};

// POST /:invoiceId/tax-preview — non-committed SalesOrder estimate (spec §7, §9)
exports.previewInvoiceTax = asyncHandler(async (req, res) => {
  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) return notFound(res, "Invoice not found");
  const { error: accessError, code } = await checkLeadAccess(invoice.leadId, req.user);
  if (accessError) return code === 404 ? notFound(res, accessError) : forbidden(res, accessError);

  // Apply any supplied draft changes to a NON-persisted copy for the estimate.
  if (req.body && Object.keys(req.body).length) applyInvoiceBodyFields(invoice, req.body);

  const result = await taxOrchestrator.previewInvoiceTax(invoice, {});
  if (result.skipped) {
    return success(res, { taxStatus: "unavailable", reason: result.reason, message: result.error, preview: null });
  }
  return success(res, { taxStatus: "estimate", provider: result.provider, preview: result.preview });
});

// POST /:invoiceId/tax-adjust — corrections / refunds / voids (spec §7, §9)
exports.adjustInvoiceTax = asyncHandler(async (req, res) => {
  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) return notFound(res, "Invoice not found");
  const { error: accessError, code } = await checkLeadAccess(invoice.leadId, req.user);
  if (accessError) return code === 404 ? notFound(res, accessError) : forbidden(res, accessError);

  const action = String(req.body?.action || "adjust").toLowerCase();
  if (!["adjust", "void"].includes(action)) return badRequest(res, "action must be 'adjust' or 'void'");
  const reason = String(req.body?.reason || "").trim();

  const result = await taxOrchestrator.adjustInvoiceTax(invoice._id, { action, reason });
  if (result.skipped) {
    return badRequest(res, result.error || "Tax adjustment could not be applied", {
      reason: result.reason || "skipped",
    });
  }
  return success(res, { mode: result.mode, snapshot: result.snapshot || null }, "Tax adjustment applied");
});

// GET /:invoiceId/tax — persisted tax breakdown/status (spec §7)
exports.getInvoiceTax = asyncHandler(async (req, res) => {
  const invoice = await Invoice.findById(req.params.invoiceId).select("leadId").lean();
  if (!invoice) return notFound(res, "Invoice not found");
  const { error: accessError, code } = await checkLeadAccess(invoice.leadId, req.user);
  if (accessError) return code === 404 ? notFound(res, accessError) : forbidden(res, accessError);

  const tax = await taxOrchestrator.getInvoiceTax(req.params.invoiceId);
  if (tax.error === "not_found") return notFound(res, "Invoice not found");
  return success(res, { tax });
});

const pickPaymentProofReviewNotes = (body = {}) =>
  String(body.reviewNotes || body.notes || body.note || "").trim();

const assertPaymentProofReviewerAccess = async (invoice, req, res) => {
  if (req.user.role === "sales") {
    const lead = await Lead.findById(invoice.leadId);
    if (!lead || String(lead.assignedSales) !== String(req.user._id)) {
      forbidden(res, "Access denied");
      return false;
    }
    return true;
  }
  if (req.user.role === "plant") {
    const access = await assertPlantProjectAccess(invoice.leadId, req);
    if (access.error) {
      if (access.code === 404) notFound(res, access.error);
      else forbidden(res, access.error);
      return false;
    }
    return true;
  }
  return true;
};
const {
  AUDIT_ACTIONS,
  INVOICE_STATUSES,
  INVOICE_CREATE_MIN_LIFECYCLE_STAGE,
} = require("../../config/constants");
const { isLifecycleAtLeast } = require("../../utils/leadLifecycle.util");
const { resolveOutboundRecipients } = require("../../utils/outboundEmail");
const {
  generateInvoiceListExcel,
  generateInvoiceListPdf,
} = require("../../utils/exportInvoices");
const {
  resolveChargedInvoiceTax,
  computeChargedInvoiceTotals,
} = require("../../utils/invoiceTotals.util");
const INVOICE_USER_FIELDS = "name email role";

const loadPaymentScheduleForInvoice = async (invoice) => {
  const leadId = invoice.leadId?._id || invoice.leadId;
  if (leadId) {
    const byLead = await PaymentSchedule.findOne({ leadId }).lean();
    if (byLead) return byLead;
  }
  if (invoice.paymentScheduleId) {
    return PaymentSchedule.findById(invoice.paymentScheduleId).lean();
  }
  return null;
};

const {
  applyInvoiceBillingFields,
  ensureInvoiceBillingDefaultsOnCreate,
  resolveInvoiceBillingForResponse,
  getDefaultBillingAddress,
  getDefaultBankDetails,
  isDefaultBillingAddressFor,
} = require("../../utils/invoiceBilling.util");

const INVOICE_BODY_FIELDS = [
  "date",
  "daysToPay",
  "lineItems",
  "description",
  "subtotal",
  "markupTotal",
  "tax",
  "discount",
  "depositAmount",
  "totalAmount",
  // Tax context metadata (spec §3)
  "orderType",
  "installationProvider",
  "exemption",
  "shipToAddress",
];

const INVOICE_EDITABLE_STATUSES = ["draft", "sent"];
const APPROVAL_STATUSES = [
  "not_submitted",
  "pending_approval",
  "approved",
  "rejected",
];
const PENDING_APPROVAL_ALIASES = ["pending", "pending_approval"];

const toBooleanQuery = (value) => {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  const normalized = String(value).trim().toLowerCase();
  return ["1", "true", "yes", "y"].includes(normalized);
};

const pushApprovalHistory = (
  invoice,
  { status, note = "", by = null, at = new Date(), revision = null },
) => {
  invoice.approval = invoice.approval || {};
  invoice.approval.history = Array.isArray(invoice.approval.history)
    ? invoice.approval.history
    : [];
  invoice.approval.history.push({
    status,
    note,
    by,
    at,
    revision: revision != null ? revision : Number(invoice.revision || 1),
  });
};

const notifyAdminsInvoicePendingApproval = async (invoice, { note } = {}) => {
  if (!invoice?._id || invoice.approval?.status !== "pending_approval") return;
  const amt =
    invoice.totalAmount != null
      ? `$${Number(invoice.totalAmount).toLocaleString(undefined, {
          minimumFractionDigits: 0,
          maximumFractionDigits: 2,
        })}`
      : "";
  await notifyAdminsApprovalRequest({
    title: "Invoice pending approval",
    entityLabel: "Invoice",
    entityRef: [invoice.invoiceNumber, amt].filter(Boolean).join(" "),
    leadId: invoice.leadId,
    refId: invoice._id,
    refModel: "Invoice",
    type: "invoice",
    note: note || "",
  });
};

const notifyInvoiceSubmitterReviewed = (invoice, opts) =>
  notifySubmitterOutcome({
    userId: invoice.approval?.submittedBy,
    leadId: invoice.leadId,
    refId: invoice._id,
    refModel: "Invoice",
    type: "invoice",
    ...opts,
  });

const buildApprovalRequests = (invoice) => {
  const history = Array.isArray(invoice.approval?.history)
    ? invoice.approval.history
    : [];
  const requests = [];
  let open = null;

  const closeOpen = (status, event) => {
    if (!open) return;
    open.status = status;
    open.closedAt = event?.at || null;
    open.closedNote = event?.note || "";
    open.current = false;
    requests.push(open);
    open = null;
  };

  for (const event of history) {
    const status = event?.status;
    if (status === "pending_approval") {
      closeOpen("cancelled", event);
      open = {
        status: "pending_approval",
        revision: event.revision != null ? event.revision : null,
        submittedAt: event.at || null,
        submittedBy: event.by || null,
        note: event.note || "",
        current: true,
      };
    } else if (status === "cancelled" || status === "not_submitted") {
      closeOpen("cancelled", event);
    } else if (
      status === "approved" ||
      status === "rejected" ||
      status === "sent"
    ) {
      closeOpen(status, event);
    }
  }

  if (open) {
    const currentApproval = invoice.approval?.status || "not_submitted";
    if (currentApproval === "pending_approval") {
      open.current = true;
    } else if (currentApproval === "not_submitted") {
      open.status = "cancelled";
      open.current = false;
    } else {
      open.status = currentApproval;
      open.current = false;
    }
    requests.push(open);
  }

  return requests;
};

const getWorkflowStatus = (invoice) => {
  if (invoice.status === "sent") return "sent";
  const approval = invoice.approval?.status || "not_submitted";
  if (approval === "pending_approval") return "pending_approval";
  if (approval === "approved") return "approved";
  if (approval === "rejected") return "rejected";
  return "draft";
};

const getUnifiedInvoiceStatus = (invoice) => {
  if (invoice.status === "paid") return "paid";
  if (invoice.status === "cancelled") return "cancelled";
  if (invoice.status === "overdue") return "overdue";
  if (invoice.status === "sent") return "sent";
  return getWorkflowStatus(invoice);
};

/** Charged tax for invoice UI: prefer invoice.tax, else sum of line taxAmount. */

// Write the charged tax/total onto a mongoose invoice doc before it is sent or paid.
const persistChargedInvoiceTotals = (doc) => {
  if (!doc || doc.status === "paid") return;
  const { tax, totalAmount } = computeChargedInvoiceTotals(doc);
  if (toFiniteNumber(doc.tax, 0) !== tax) doc.tax = tax;
  if (toFiniteNumber(doc.totalAmount, 0) !== toFiniteNumber(totalAmount, 0)) doc.totalAmount = totalAmount;
};

const decorateInvoiceForResponse = (invoiceLike) => {
  if (!invoiceLike) return invoiceLike;
  const invoice =
    typeof invoiceLike.toObject === "function"
      ? invoiceLike.toObject()
      : { ...invoiceLike };
  invoice.approvalStatus = invoice.approval?.status || "not_submitted";
  invoice.paymentStatus = invoice.status;
  invoice.workflowStatus = getWorkflowStatus(invoice);
  // Frontend-friendly single status across approval + payment stages.
  invoice.invoiceStatus = getUnifiedInvoiceStatus(invoice);
  invoice.sendBlockReason = assertInvoiceReadyToSend(invoice);
  invoice.canSend = !invoice.sendBlockReason;
  invoice.approvalRequests = [...buildApprovalRequests(invoice)].reverse();
  if (invoice.approval) {
    invoice.approval.history = [...(invoice.approval.history || [])].reverse();
  }
  const billing = resolveInvoiceBillingForResponse(invoice);
  invoice.companyBrand = normalizeInvoiceBrand(invoice.companyBrand) || "SBD";
  invoice.company = companyForResponse(invoice);
  invoice.billingAddress = billing.billingAddress;
  invoice.bankDetails = billing.bankDetails;
  invoice.recipientAddress = billing.recipientAddress;

  // Align Tax column + Subtotal Tax row, and make the total include that tax (INV-0056).
  const chargedTax = resolveChargedInvoiceTax(invoice);
  invoice.totalAmount = computeChargedInvoiceTotals(invoice).totalAmount;
  invoice.tax = chargedTax;
  const ava = invoice.avalara && typeof invoice.avalara === "object" ? { ...invoice.avalara } : null;
  if (ava) {
    const committed = String(ava.documentStatus || "") === "Committed";
    const isEstimate =
      !committed &&
      (ava.estimate === true ||
        ava.testOnly === true ||
        String(ava.documentStatus || "") === "Saved");
    if (isEstimate && chargedTax > 0) {
      // Keep AvaTax figure for debug; do not let it drive the summary Tax row.
      if (ava.totalTax != null && Math.abs(Number(ava.totalTax) - chargedTax) > 0.009) {
        ava.estimatedTotalTax = Number(ava.totalTax);
      }
      ava.totalTax = chargedTax;
      ava.chargedTax = chargedTax;
      ava.estimateNote =
        ava.estimatedTotalTax != null
          ? "Summary Tax uses quote/line tax; estimatedTotalTax is AvaTax estimate only."
          : undefined;
    }
    invoice.avalara = ava;
  }

  return invoice;
};

const ensureApprovalState = (invoice) => {
  if (!invoice.approval) invoice.approval = {};
  if (!invoice.approval.status) invoice.approval.status = "not_submitted";
  if (!Array.isArray(invoice.approval.history)) invoice.approval.history = [];
};

const checkLeadAccess = async (leadId, user) => {
  const lead = await Lead.findById(leadId);
  if (!lead) return { error: "Lead not found", code: 404 };
  if (
    user.role === "sales" &&
    String(lead.assignedSales) !== String(user._id)
  ) {
    return { error: "Access denied", code: 403 };
  }
  return { lead };
};

const assertInvoiceReadyToSend = (invoice) => {
  ensureApprovalState(invoice);
  if (invoice.status === "paid") return "Paid invoices cannot be sent";
  if (invoice.status === "cancelled")
    return "Cancelled invoices cannot be sent";
  if (invoice.approval.status !== "approved") {
    return "Invoice must be approved by admin before sending";
  }
  if (
    invoice.approval.approvedRevision != null &&
    Number(invoice.approval.approvedRevision) !== Number(invoice.revision || 1)
  ) {
    return "Invoice was edited after approval. Please resubmit for admin approval.";
  }
  return null;
};

const applyInvoiceSentFields = (
  invoice,
  {
    sendMethod,
    sentTo = "",
    sentCc = [],
    sentMessage = "",
    sentAt = new Date(),
  } = {},
) => {
  invoice.status = "sent";
  invoice.sentAt = sentAt;
  invoice.sendMethod = sendMethod;
  invoice.sentTo = sentTo || "";
  invoice.sentCc = Array.isArray(sentCc) ? sentCc : [];
  invoice.sentMessage = sentMessage || "";
};

const applyInvoiceBodyFields = (target, body) => {
  INVOICE_BODY_FIELDS.forEach((k) => {
    if (body[k] !== undefined) target[k] = body[k];
  });
  applyInvoiceBillingFields(target, body);
};

exports.getInvoiceBillingDefaults = asyncHandler(async (req, res) =>
  success(res, {
    companyBrand: normalizeInvoiceBrand(req.query.companyBrand) || "SBD",
    company: companyForResponse({ companyBrand: normalizeInvoiceBrand(req.query.companyBrand) || "SBD" }),
    companies: ["SBD", "SM"].map((b) => companyForResponse({ companyBrand: b })),
    billingAddress: getDefaultBillingAddress(normalizeInvoiceBrand(req.query.companyBrand) || "SBD"),
    bankDetails: getDefaultBankDetails(),
    recipientAddress: {
      companyName: "",
      line1: "",
      line2: "",
      city: "",
      state: "",
      postalCode: "",
      country: "",
      lines: [],
    },
  }),
);

const toFiniteNumber = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const pickSalesTax = (source = {}) => {
  const salesTax =
    source.salesTax ||
    source.fullQuoteResult?.salesTax ||
    source.storagePricingResult?.salesTax ||
    {};
  return {
    taxAmount: toFiniteNumber(salesTax.amount, 0),
    taxRate: toFiniteNumber(salesTax.rate, 0),
  };
};

const resolveQuoteSalesTaxForLead = async (
  leadId,
  explicitQuotationId = null,
) => {
  let quotation = null;
  if (explicitQuotationId) {
    quotation = await Quotation.findOne({
      _id: explicitQuotationId,
      leadId,
    }).lean();
  }
  if (!quotation) {
    quotation =
      (await Quotation.findOne({ leadId, status: "sent" })
        .sort({ sentAt: -1, createdAt: -1 })
        .lean()) ||
      (await Quotation.findOne({ leadId, status: "accepted" })
        .sort({ createdAt: -1 })
        .lean()) ||
      (await Quotation.findOne({ leadId }).sort({ createdAt: -1 }).lean());
  }
  if (!quotation) return { quotationId: null, taxAmount: 0, taxRate: 0 };

  let taxAmount = 0;
  let taxRate = 0;
  if (quotation.sourceEstimateId) {
    const estimate = await EstimateQuote.findById(quotation.sourceEstimateId)
      .select("salesTax storagePricingResult fullQuoteResult")
      .lean();
    const picked = pickSalesTax(estimate || {});
    taxAmount = picked.taxAmount;
    taxRate = picked.taxRate;
  }

  return { quotationId: quotation._id, taxAmount, taxRate };
};

const applyQuoteTaxToInvoiceData = (invoiceData, quoteTax) => {
  if (!quoteTax?.taxAmount) return invoiceData;
  const bodyTax = toFiniteNumber(invoiceData.tax, 0);
  if (bodyTax > 0) return invoiceData;

  const taxAmount = quoteTax.taxAmount;
  invoiceData.tax = taxAmount;

  const subtotal = toFiniteNumber(invoiceData.subtotal, 0);
  const markupTotal = toFiniteNumber(invoiceData.markupTotal, 0);
  const discount = toFiniteNumber(invoiceData.discount, 0);
  const currentTotal = toFiniteNumber(invoiceData.totalAmount, 0);
  const pretax = subtotal + markupTotal - discount;
  const postedAmount = currentTotal || pretax;

  // Quotation grand total already includes sales tax. If the invoice was posted
  // as a single figure (line/subtotal/total all match, no tax split), peel tax
  // out instead of adding it on top.
  const postedWithoutTaxSplit =
    !currentTotal || Math.abs(currentTotal - pretax) < 0.51;
  if (postedWithoutTaxSplit && postedAmount > taxAmount) {
    const pretaxAmount = Math.round((postedAmount - taxAmount) * 100) / 100;
    invoiceData.subtotal = pretaxAmount;
    invoiceData.totalAmount = postedAmount;
    if (
      Array.isArray(invoiceData.lineItems) &&
      invoiceData.lineItems.length === 1
    ) {
      const line = invoiceData.lineItems[0] || {};
      const lineTotal = toFiniteNumber(line.total, 0);
      if (!lineTotal || Math.abs(lineTotal - postedAmount) < 0.51) {
        const qty = toFiniteNumber(line.quantity, 1) || 1;
        line.total = pretaxAmount;
        line.rate = Math.round((pretaxAmount / qty) * 100) / 100;
        invoiceData.lineItems[0] = line;
      }
    }
    return invoiceData;
  }

  if (!currentTotal || Math.abs(currentTotal - pretax) < 0.51) {
    invoiceData.totalAmount = pretax + taxAmount;
  }

  return invoiceData;
};

const resolvePaymentScheduleStage = async (leadId, paymentScheduleStageId) => {
  const schedule = await PaymentSchedule.findOne({
    leadId,
    "stages._id": paymentScheduleStageId,
  })
    .select("_id")
    .lean();
  if (!schedule)
    return { error: "Payment schedule stage not found for this project" };
  return { paymentScheduleId: schedule._id, paymentScheduleStageId };
};

const setPaymentScheduleStageInvoiced = async (
  leadId,
  paymentScheduleStageId,
  invoiceId,
) => {
  await PaymentSchedule.findOneAndUpdate(
    { leadId, "stages._id": paymentScheduleStageId },
    {
      $set: { "stages.$.invoiceId": invoiceId, "stages.$.status": "invoiced" },
    },
  );
};

const unlinkInvoiceFromPaymentStage = async (
  leadId,
  paymentScheduleStageId,
  invoiceId,
) => {
  if (!paymentScheduleStageId) return;
  const schedule = await PaymentSchedule.findOne({
    leadId,
    "stages._id": paymentScheduleStageId,
    "stages.invoiceId": invoiceId,
  }).lean();
  if (!schedule) return;

  const stage = schedule.stages.find(
    (s) => String(s._id) === String(paymentScheduleStageId),
  );
  const resetStatus = stage?.status === "invoiced" ? "pending" : stage?.status;

  await PaymentSchedule.findOneAndUpdate(
    { leadId, "stages._id": paymentScheduleStageId },
    {
      $set: {
        "stages.$.invoiceId": null,
        ...(resetStatus ? { "stages.$.status": resetStatus } : {}),
      },
    },
  );
};

const applyPaymentScheduleStageLink = async (
  invoice,
  paymentScheduleStageId,
) => {
  const previousStageId = invoice.paymentScheduleStageId;

  if (
    previousStageId &&
    String(previousStageId) !== String(paymentScheduleStageId || "")
  ) {
    await unlinkInvoiceFromPaymentStage(
      invoice.leadId,
      previousStageId,
      invoice._id,
    );
  }

  if (paymentScheduleStageId) {
    const resolved = await resolvePaymentScheduleStage(
      invoice.leadId,
      paymentScheduleStageId,
    );
    if (resolved.error) return resolved;
    invoice.paymentScheduleId = resolved.paymentScheduleId;
    invoice.paymentScheduleStageId = resolved.paymentScheduleStageId;
    await setPaymentScheduleStageInvoiced(
      invoice.leadId,
      paymentScheduleStageId,
      invoice._id,
    );
  } else {
    invoice.paymentScheduleId = null;
    invoice.paymentScheduleStageId = null;
  }

  return {};
};

// ── Issuing company (SBD / SM) ────────────────────────────────────────────────
// Invoice brand when none is sent: the linked quotation's brand, else the lead's latest
// quotation, else SBD (unchanged default).
const resolveInvoiceBrandForLead = async (leadId, quotationId) => {
  let q = null;
  if (quotationId && mongoose.Types.ObjectId.isValid(String(quotationId))) {
    q = await Quotation.findOne({ _id: quotationId, leadId }).select("companyBrand").lean();
  }
  if (!q?.companyBrand) {
    q = await Quotation.findOne({ leadId, companyBrand: { $in: ["SM", "SBD"] } })
      .sort({ createdAt: -1 })
      .select("companyBrand")
      .lean();
  }
  return q?.companyBrand || "SBD";
};

// Switch brand; the "From" address follows only if it was still the old brand's default.
const applyInvoiceBrand = (invoice, brand) => {
  const previous = invoice.companyBrand || "SBD";
  invoice.companyBrand = brand;
  if (previous !== brand && isDefaultBillingAddressFor(invoice.billingAddress, previous)) {
    invoice.billingAddress = getDefaultBillingAddress(brand);
  }
  return previous;
};

const companyForResponse = (invoice) => {
  const c = getInvoiceCompany(invoice.companyBrand);
  return { key: c.key, name: c.name, addressLines: c.addressLines, email: c.email, website: c.website, logoUrl: c.logoUrl };
};

exports.createInvoice = asyncHandler(async (req, res) => {
  const leadId = req.params.leadId;
  if (!leadId) return badRequest(res, "leadId is required in the URL path");

  const { lead, error, code } = await checkLeadAccess(leadId, req.user);
  if (error) return code === 404 ? notFound(res, error) : forbidden(res, error);

  if (
    !isLifecycleAtLeast(
      lead.lifecycleStatus,
      INVOICE_CREATE_MIN_LIFECYCLE_STAGE,
    )
  ) {
    return badRequest(
      res,
      `Invoice can only be created when the lead lifecycle is at least ${INVOICE_CREATE_MIN_LIFECYCLE_STAGE.replace(/_/g, " ")}`,
    );
  }

  // PO number logic:
  // First invoice on this lead: auto-generate a new PO number
  // Second+ invoice on same lead: carry forward the first invoice's PO number
  const existingInvoice = await Invoice.findOne({ leadId })
    .sort({ createdAt: 1 })
    .lean();
  let poNumber;
  if (existingInvoice?.poNumber) {
    poNumber = existingInvoice.poNumber;
  } else {
    poNumber = await generatePONumber();
  }

  const invoiceData = { invoiceType: "customer" };
  if (req.body.companyBrand !== undefined && req.body.companyBrand !== null && req.body.companyBrand !== "") {
    const brand = normalizeInvoiceBrand(req.body.companyBrand);
    if (!brand) return badRequest(res, "companyBrand must be SBD (Steel Building Depot) or SM (Storage Materials)");
    invoiceData.companyBrand = brand;
  } else {
    invoiceData.companyBrand = await resolveInvoiceBrandForLead(leadId, req.body.quotationId);
  }
  applyInvoiceBodyFields(invoiceData, req.body);
  ensureInvoiceBillingDefaultsOnCreate(invoiceData, { invoiceType: "customer" });

  if (
    !invoiceData.recipientAddress?.line1 &&
    !(invoiceData.recipientAddress?.lines || []).length
  ) {
    const customer = await Customer.findById(lead.customerId)
      .select("firstName lastName company location")
      .lean();
    if (customer) {
      invoiceData.recipientAddress = {
        companyName:
          [customer.firstName, customer.lastName].filter(Boolean).join(" ") ||
          customer.company ||
          "",
        line1: customer.location || "",
        line2: "",
        city: "",
        state: "",
        postalCode: "",
        country: "",
        lines: customer.location ? [customer.location] : [],
      };
    }
  }
  const quoteTax = await resolveQuoteSalesTaxForLead(
    leadId,
    req.body.quotationId,
  );
  applyQuoteTaxToInvoiceData(invoiceData, quoteTax);
  invoiceData.shipToAddress = buildInstallAddressFromLead(lead);

  // Seed exemption from the customer's default when the invoice body didn't set one (§3).
  if (invoiceData.exemption === undefined && lead.customerId) {
    const exCustomer = await Customer.findById(lead.customerId).select("taxExemption").lean();
    if (exCustomer?.taxExemption?.isExempt) {
      invoiceData.exemption = {
        isExempt: true,
        entityUseCode: exCustomer.taxExemption.entityUseCode || "",
        exemptionNo: exCustomer.taxExemption.exemptionNo || "",
        certificateRef: exCustomer.taxExemption.certificateRef || "",
        reason: "Seeded from customer default",
      };
    }
  }

  // Auto-seed Payment Schedule from quote milestones (same source as quote preview).
  const seededSchedule = await ensurePaymentScheduleFromEstimate({
    lead,
    userId: req.user._id,
    quotationId: quoteTax.quotationId || req.body.quotationId || null,
  });

  const { paymentScheduleStageId } = req.body;
  let paymentScheduleId = seededSchedule.schedule?._id || null;

  if (paymentScheduleStageId) {
    const resolved = await resolvePaymentScheduleStage(
      leadId,
      paymentScheduleStageId,
    );
    if (resolved.error) return badRequest(res, resolved.error);
    paymentScheduleId = resolved.paymentScheduleId;
  }

  // Retry on rare invoiceNumber collisions (concurrent creates)
  let invoice;
  let invoiceNumber;
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    invoiceNumber = await generateInvoiceNumber();
    try {
      invoice = await Invoice.create({
        ...invoiceData,
        invoiceNumber,
        poNumber,
        createdBy: req.user._id,
        leadId,
        customerId: lead.customerId,
        quotationId: quoteTax.quotationId || req.body.quotationId || null,
        paymentScheduleId,
        paymentScheduleStageId: paymentScheduleStageId || null,
        approval:
          req.user.role === "sales"
            ? {
                status: "pending_approval",
                submittedBy: req.user._id,
                submittedAt: new Date(),
                history: [
                  {
                    status: "pending_approval",
                    note: "Invoice submitted for admin approval on create",
                    by: req.user._id,
                    at: new Date(),
                    revision: 1,
                  },
                ],
              }
            : {
                status: "approved",
                reviewedBy: req.user._id,
                reviewedAt: new Date(),
                approvedRevision: 1,
                history: [
                  {
                    status: "approved",
                    note: "Admin-created invoice auto-approved",
                    by: req.user._id,
                    at: new Date(),
                    revision: 1,
                  },
                ],
              },
      });
      break;
    } catch (err) {
      const isDupInvoiceNumber =
        err?.code === 11000 &&
        (err?.keyPattern?.invoiceNumber ||
          String(err?.message || "").includes("invoiceNumber"));
      if (!isDupInvoiceNumber || attempt === maxAttempts) throw err;
    }
  }

  if (paymentScheduleStageId) {
    await setPaymentScheduleStageInvoiced(
      leadId,
      paymentScheduleStageId,
      invoice._id,
    );
  }

  await auditService.log({
    type: "invoice",
    action: AUDIT_ACTIONS.INVOICE_CREATED,
    leadId,
    customerId: lead.customerId,
    performedBy: req.user._id,
    metadata: {
      invoiceNumber,
      totalAmount: invoice.totalAmount,
      approvalStatus: invoice.approval?.status || "not_submitted",
    },
  });
  if (req.user.role === "sales") {
    await auditService.log({
      type: "invoice",
      action: AUDIT_ACTIONS.INVOICE_SUBMITTED_FOR_APPROVAL,
      leadId,
      customerId: lead.customerId,
      performedBy: req.user._id,
      metadata: {
        invoiceId: invoice._id,
        invoiceNumber,
        source: "create_invoice",
      },
    });
    await notifyAdminsInvoicePendingApproval(invoice);
  } else {
    await auditService.log({
      type: "invoice",
      action: AUDIT_ACTIONS.INVOICE_APPROVED,
      leadId,
      customerId: lead.customerId,
      performedBy: req.user._id,
      metadata: {
        invoiceId: invoice._id,
        invoiceNumber,
        source: "create_invoice_admin",
      },
    });
  }

  try {
    await taxOrchestrator.calculateInvoiceTax(invoice, { lead });
    await invoice.save();
  } catch (taxErr) {
    console.warn('[tax] calculate on create:', taxErr.message);
  }

  const paymentScheduleDoc = seededSchedule.schedule
    ? typeof seededSchedule.schedule.toObject === "function"
      ? seededSchedule.schedule.toObject()
      : seededSchedule.schedule
    : await PaymentSchedule.findOne({ leadId }).lean();

  return created(res, {
    invoice: decorateInvoiceForResponse(invoice),
    paymentSchedule: paymentScheduleDoc || null,
    paymentScheduleSeededFromQuote: Boolean(seededSchedule.seeded),
  });
});

exports.getInvoice = asyncHandler(async (req, res) => {
  const invoice = await Invoice.findById(req.params.invoiceId)
    .populate("createdBy", INVOICE_USER_FIELDS)
    .populate("paidBy", INVOICE_USER_FIELDS)
    .populate("approval.submittedBy", INVOICE_USER_FIELDS)
    .populate("approval.reviewedBy", INVOICE_USER_FIELDS)
    .populate("approval.history.by", INVOICE_USER_FIELDS)
    .lean();
  if (!invoice) return notFound(res, "Invoice not found");

  const { error: accessError, code } = await checkLeadAccess(
    invoice.leadId,
    req.user,
  );
  if (accessError)
    return code === 404
      ? notFound(res, accessError)
      : forbidden(res, accessError);

  const paymentSchedule = await PaymentSchedule.findOne({
    leadId: invoice.leadId,
  }).lean();
  return success(res, {
    invoice: decorateInvoiceForResponse(invoice),
    paymentSchedule,
  });
});

exports.updateInvoice = asyncHandler(async (req, res) => {
  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) return notFound(res, "Invoice not found");
  if (invoice.status === "cancelled")
    return badRequest(res, "Cancelled invoices cannot be edited");

  const { error, code } = await checkLeadAccess(invoice.leadId, req.user);
  if (error) return code === 404 ? notFound(res, error) : forbidden(res, error);

  // Company toggle: letterhead only (amounts unchanged), so no re-approval. Paid invoices keep
  // the company they were paid under.
  if (req.body.companyBrand !== undefined && req.body.companyBrand !== null) {
    const brand = normalizeInvoiceBrand(req.body.companyBrand);
    if (!brand) return badRequest(res, "companyBrand must be SBD (Steel Building Depot) or SM (Storage Materials)");
    if (brand !== (invoice.companyBrand || "SBD")) {
      if (invoice.status === "paid") {
        return badRequest(res, "Paid invoices can't change company");
      }
      applyInvoiceBrand(invoice, brand);
      // A billingAddress sent in the same request still wins below.
    }
  }

  const hasPaymentStageUpdate = req.body.paymentScheduleStageId !== undefined;
  const hasBillingUpdates =
    req.body.billingAddress !== undefined ||
    req.body.bankDetails !== undefined ||
    req.body.recipientAddress !== undefined;
  const hasLineOrAmountUpdates = INVOICE_BODY_FIELDS.some(
    (k) => req.body[k] !== undefined,
  );
  const hasBodyFieldUpdates = hasLineOrAmountUpdates || hasBillingUpdates;
  let replacedPendingApproval = false;
  ensureApprovalState(invoice);

  if ((hasBillingUpdates || invoice.isModified("companyBrand")) && !hasLineOrAmountUpdates) {
    applyInvoiceBillingFields(invoice, req.body);
    await invoice.save();
    return success(res, { invoice: decorateInvoiceForResponse(invoice) });
  }

  if (
    hasBodyFieldUpdates &&
    !INVOICE_EDITABLE_STATUSES.includes(invoice.status)
  ) {
    return badRequest(res, "Only draft and sent invoices can be edited");
  }

  if (hasBodyFieldUpdates) {
    applyInvoiceBodyFields(invoice, req.body);
    const prevRevision = Number(invoice.revision || 1);
    const wasSent = invoice.status === "sent";
    invoice.revision = prevRevision + 1;
    if (wasSent && hasLineOrAmountUpdates) {
      invoice.status = "draft";
      pushApprovalHistory(invoice, {
        status: "not_submitted",
        note: `Invoice edited after send (revision ${invoice.revision}) — re-approve and send again`,
        by: req.user._id,
        revision: invoice.revision,
      });
      if (req.user.role === "admin") {
        invoice.approval.status = "approved";
        invoice.approval.reviewedBy = req.user._id;
        invoice.approval.reviewedAt = new Date();
        invoice.approval.approvedRevision = invoice.revision;
        pushApprovalHistory(invoice, {
          status: "approved",
          note: "Admin edit after send — auto-approved for resend",
          by: req.user._id,
          revision: invoice.revision,
        });
      } else {
        invoice.approval.status = "not_submitted";
        invoice.approval.submittedBy = null;
        invoice.approval.submittedAt = null;
        invoice.approval.reviewedBy = null;
        invoice.approval.reviewedAt = null;
        invoice.approval.rejectionReason = "";
        invoice.approval.approvedRevision = null;
      }
    } else if (
      invoice.status !== "sent" &&
      invoice.status !== "paid" &&
      invoice.status !== "cancelled"
    ) {
      const prevApproval = invoice.approval?.status || "not_submitted";
      if (prevApproval === "pending_approval") {
        pushApprovalHistory(invoice, {
          status: "cancelled",
          note: `Previous approval request cancelled after edit (revision ${prevRevision})`,
          by: req.user._id,
          revision: prevRevision,
        });
        invoice.approval.status = "pending_approval";
        invoice.approval.submittedBy = req.user._id;
        invoice.approval.submittedAt = new Date();
        invoice.approval.reviewedBy = null;
        invoice.approval.reviewedAt = null;
        invoice.approval.rejectionReason = "";
        invoice.approval.approvedRevision = null;
        pushApprovalHistory(invoice, {
          status: "pending_approval",
          note: `New approval request after edit (revision ${invoice.revision})`,
          by: req.user._id,
          revision: invoice.revision,
        });
        replacedPendingApproval = true;
      } else if (["approved", "rejected"].includes(prevApproval)) {
        invoice.approval.status = "not_submitted";
        invoice.approval.reviewedBy = null;
        invoice.approval.reviewedAt = null;
        invoice.approval.rejectionReason = "";
        invoice.approval.approvedRevision = null;
        pushApprovalHistory(invoice, {
          status: "not_submitted",
          note: `Approval reset after invoice edit (from ${prevApproval})`,
          by: req.user._id,
        });
      }
    }
  }

  if (hasPaymentStageUpdate) {
    if (!INVOICE_EDITABLE_STATUSES.includes(invoice.status)) {
      return badRequest(
        res,
        "Payment schedule stage can only be changed on draft or sent invoices",
      );
    }
    const linkResult = await applyPaymentScheduleStageLink(
      invoice,
      req.body.paymentScheduleStageId,
    );
    if (linkResult.error) return badRequest(res, linkResult.error);
  }

  if (
    invoice.invoiceType === "customer" &&
    invoice.status === "draft" &&
    (hasLineOrAmountUpdates || hasBodyFieldUpdates)
  ) {
    try {
      const leadDoc = await Lead.findById(invoice.leadId).lean();
      await taxOrchestrator.calculateInvoiceTax(invoice, { lead: leadDoc });
    } catch (taxErr) {
      console.warn("[tax] calculate on update:", taxErr.message);
    }
  }

  await invoice.save();

  await auditService.log({
    type: "invoice",
    action: AUDIT_ACTIONS.INVOICE_EDITED,
    leadId: invoice.leadId,
    customerId: invoice.customerId,
    performedBy: req.user._id,
    metadata: {
      invoiceId: invoice._id,
      revision: invoice.revision,
      approvalStatus: invoice.approval?.status || "not_submitted",
    },
  });
  if (replacedPendingApproval) {
    await auditService.log({
      type: "invoice",
      action: AUDIT_ACTIONS.INVOICE_SUBMITTED_FOR_APPROVAL,
      leadId: invoice.leadId,
      customerId: invoice.customerId,
      performedBy: req.user._id,
      metadata: {
        invoiceId: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        revision: invoice.revision,
        source: "edit_pending_invoice",
      },
    });
    await notifyAdminsInvoicePendingApproval(invoice);
  }

  return success(res, { invoice: decorateInvoiceForResponse(invoice) });
});

exports.sendInvoice = asyncHandler(async (req, res) => {
  if (!mailer.isEmailConfigured()) {
    return badRequest(
      res,
      "Email service is not configured. Set SENDGRID_API_KEY.",
    );
  }

  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) return notFound(res, "Invoice not found");

  const { error: accessError, code } = await checkLeadAccess(
    invoice.leadId,
    req.user,
  );
  if (accessError)
    return code === 404
      ? notFound(res, accessError)
      : forbidden(res, accessError);

  const readyError = assertInvoiceReadyToSend(invoice);
  if (readyError) return badRequest(res, readyError);

  const customer = await Customer.findById(invoice.customerId);
  if (!customer) return notFound(res, "Customer not found");
  const recipients = resolveOutboundRecipients({
    body: req.body,
    fallbackToEmail: customer.email,
  });
  if (recipients.error) return badRequest(res, recipients.error);
  const customMessage = recipients.customMessage;
  const messageSourceKey = recipients.messageSourceKey;

  const runningJob = await findActiveEmailSendJob({
    type: "invoice",
    resourceId: invoice._id,
  });

  const paymentSchedule = await loadPaymentScheduleForInvoice(invoice);
  const paymentScheduleStageCount = Array.isArray(paymentSchedule?.stages)
    ? paymentSchedule.stages.length
    : 0;

  if (!runningJob) {
    // §9/§10 — confirm/commit tax BEFORE finalizing. Do not send on unconfirmed tax.
    const taxResult = await commitTaxForFinalization(invoice._id);
    if (taxResult.blocked) {
      invoice.avalara = {
        ...(invoice.avalara ? invoice.avalara.toObject?.() || invoice.avalara : {}),
        lastError: taxResult.message || "",
        correlationId: taxResult.correlationId || invoice.avalara?.correlationId || "",
      };
      await invoice.save();
      return error(
        res,
        `Invoice not sent — tax could not be confirmed: ${taxResult.message}`,
        409,
        {
          taxStatus: "tax_pending",
          reason: taxResult.reason,
          correlationId: taxResult.correlationId || null,
          warnings: taxResult.warnings || [],
        },
      );
    }

    const freshForSend = await Invoice.findById(invoice._id);
    applyInvoiceSentFields(freshForSend, {
      sendMethod: "platform",
      sentTo: recipients.toEmail,
      sentCc: recipients.cc,
      sentMessage: customMessage,
    });
    pushApprovalHistory(freshForSend, {
      status: "sent",
      note: `Invoice sent to ${recipients.toEmail}${recipients.cc.length ? ` (cc: ${recipients.cc.join(", ")})` : ""}`,
      by: req.user._id,
    });
    await freshForSend.save();
    invoice.set(freshForSend.toObject());

    await queueEmailSendJob({
      type: "invoice",
      resourceId: invoice._id,
      leadId: invoice.leadId,
      customerId: invoice.customerId,
      triggeredBy: req.user._id,
      payload: {
        toEmail: recipients.toEmail,
        cc: recipients.cc,
        customMessage,
        messageSourceKey,
      },
    });
  }

  const freshInvoice = await Invoice.findById(invoice._id);

  return success(
    res,
    {
      invoice: decorateInvoiceForResponse(freshInvoice || invoice),
      sendMethod: "platform",
      sentTo: recipients.toEmail,
      sentCc: recipients.cc,
      messageIncluded: Boolean(customMessage),
      messageSourceKey,
      pdfAttached: true,
      pdfWarning: null,
      paymentScheduleIncluded: paymentScheduleStageCount > 0,
      paymentScheduleStageCount,
    },
    "Invoice sent successfully",
  );
});

exports.markInvoiceSent = asyncHandler(async (req, res) => {
  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) return notFound(res, "Invoice not found");

  const { error: accessError, code } = await checkLeadAccess(
    invoice.leadId,
    req.user,
  );
  if (accessError)
    return code === 404
      ? notFound(res, accessError)
      : forbidden(res, accessError);

  if (invoice.status === "sent") {
    return badRequest(res, "Invoice is already marked as sent");
  }

  const readyError = assertInvoiceReadyToSend(invoice);
  if (readyError) return badRequest(res, readyError);

  const sentAt = req.body?.sentAt ? new Date(req.body.sentAt) : new Date();
  if (Number.isNaN(sentAt.getTime())) return badRequest(res, "Invalid sentAt");
  const note = String(req.body?.note || req.body?.message || "").trim();

  // §9/§10 — confirm/commit tax BEFORE marking sent. Do not finalize on unconfirmed tax.
  const taxResult = await commitTaxForFinalization(invoice._id);
  if (taxResult.blocked) {
    invoice.avalara = {
      ...(invoice.avalara ? invoice.avalara.toObject?.() || invoice.avalara : {}),
      lastError: taxResult.message || "",
      correlationId: taxResult.correlationId || invoice.avalara?.correlationId || "",
    };
    await invoice.save();
    return error(
      res,
      `Invoice not marked sent — tax could not be confirmed: ${taxResult.message}`,
      409,
      {
        taxStatus: "tax_pending",
        reason: taxResult.reason,
        correlationId: taxResult.correlationId || null,
        warnings: taxResult.warnings || [],
      },
    );
  }

  const freshForSend = await Invoice.findById(invoice._id);
  applyInvoiceSentFields(freshForSend, {
    sendMethod: "manual",
    sentTo: "",
    sentCc: [],
    sentMessage: note,
    sentAt,
  });
  pushApprovalHistory(freshForSend, {
    status: "sent",
    note: note || "Marked as sent (sent outside the platform)",
    by: req.user._id,
    at: sentAt,
  });
  await freshForSend.save();
  invoice.set(freshForSend.toObject());

  await auditService.log({
    type: "invoice",
    action: AUDIT_ACTIONS.INVOICE_SENT,
    leadId: invoice.leadId,
    customerId: invoice.customerId,
    performedBy: req.user._id,
    metadata: {
      invoiceId: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      sendMethod: "manual",
      sentAt,
      note: note || null,
    },
  });

  const freshInvoice = await Invoice.findById(invoice._id);

  return success(
    res,
    {
      invoice: decorateInvoiceForResponse(freshInvoice || invoice),
      sendMethod: "manual",
    },
    "Invoice marked as sent",
  );
});

exports.submitInvoiceForApproval = asyncHandler(async (req, res) => {
  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) return notFound(res, "Invoice not found");
  if (invoice.status === "sent")
    return badRequest(res, "Sent invoice cannot be submitted for approval");
  if (invoice.status === "paid")
    return badRequest(res, "Paid invoice cannot be submitted for approval");
  if (invoice.status === "cancelled")
    return badRequest(
      res,
      "Cancelled invoice cannot be submitted for approval",
    );

  const { error: accessError, code } = await checkLeadAccess(
    invoice.leadId,
    req.user,
  );
  if (accessError)
    return code === 404
      ? notFound(res, accessError)
      : forbidden(res, accessError);

  ensureApprovalState(invoice);
  invoice.approval.status = "pending_approval";
  invoice.approval.submittedBy = req.user._id;
  invoice.approval.submittedAt = new Date();
  invoice.approval.reviewedBy = null;
  invoice.approval.reviewedAt = null;
  invoice.approval.rejectionReason = "";
  invoice.approval.approvedRevision = null;
  pushApprovalHistory(invoice, {
    status: "pending_approval",
    note: req.body?.note || "Submitted for admin approval",
    by: req.user._id,
  });
  await invoice.save();

  await auditService.log({
    type: "invoice",
    action: AUDIT_ACTIONS.INVOICE_SUBMITTED_FOR_APPROVAL,
    leadId: invoice.leadId,
    customerId: invoice.customerId,
    performedBy: req.user._id,
    metadata: {
      invoiceId: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      revision: invoice.revision,
    },
  });

  await notifyAdminsInvoicePendingApproval(invoice, {
    note: req.body?.note ? String(req.body.note).trim() : "",
  });

  return success(
    res,
    { invoice: decorateInvoiceForResponse(invoice) },
    "Invoice submitted for approval",
  );
});

exports.approveInvoice = asyncHandler(async (req, res) => {
  if (req.user.role !== "admin")
    return forbidden(res, "Only admin can approve invoices");
  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) return notFound(res, "Invoice not found");
  if (invoice.status === "sent")
    return badRequest(res, "Sent invoice cannot be approved");
  if (invoice.status === "paid")
    return badRequest(res, "Paid invoice cannot be approved");
  if (invoice.status === "cancelled")
    return badRequest(res, "Cancelled invoice cannot be approved");

  ensureApprovalState(invoice);
  if (invoice.approval.status !== "pending_approval") {
    return badRequest(res, "Only pending approval invoices can be approved");
  }

  invoice.approval.status = "approved";
  invoice.approval.reviewedBy = req.user._id;
  invoice.approval.reviewedAt = new Date();
  invoice.approval.rejectionReason = "";
  invoice.approval.approvedRevision = Number(invoice.revision || 1);
  pushApprovalHistory(invoice, {
    status: "approved",
    note: req.body?.note || "Approved by admin",
    by: req.user._id,
  });
  await invoice.save();

  await auditService.log({
    type: "invoice",
    action: AUDIT_ACTIONS.INVOICE_APPROVED,
    leadId: invoice.leadId,
    customerId: invoice.customerId,
    performedBy: req.user._id,
    metadata: {
      invoiceId: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      approvedRevision: invoice.approval.approvedRevision,
    },
  });

  await notifyInvoiceSubmitterReviewed(invoice, {
    title: "Invoice approved",
    body: `Invoice ${invoice.invoiceNumber} was approved. You can send it to the customer.`,
    priority: "medium",
  });

  return success(
    res,
    { invoice: decorateInvoiceForResponse(invoice) },
    "Invoice approved",
  );
});

exports.rejectInvoice = asyncHandler(async (req, res) => {
  if (req.user.role !== "admin")
    return forbidden(res, "Only admin can reject invoices");
  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) return notFound(res, "Invoice not found");
  if (invoice.status === "sent")
    return badRequest(res, "Sent invoice cannot be rejected");
  if (invoice.status === "paid")
    return badRequest(res, "Paid invoice cannot be rejected");
  if (invoice.status === "cancelled")
    return badRequest(res, "Cancelled invoice cannot be rejected");

  ensureApprovalState(invoice);
  if (invoice.approval.status !== "pending_approval") {
    return badRequest(res, "Only pending approval invoices can be rejected");
  }

  const reason = String(req.body?.reason || req.body?.note || "").trim();
  if (!reason) return badRequest(res, "Rejection reason is required");

  invoice.approval.status = "rejected";
  invoice.approval.reviewedBy = req.user._id;
  invoice.approval.reviewedAt = new Date();
  invoice.approval.rejectionReason = reason;
  invoice.approval.approvedRevision = null;
  pushApprovalHistory(invoice, {
    status: "rejected",
    note: reason,
    by: req.user._id,
  });
  await invoice.save();

  await auditService.log({
    type: "invoice",
    action: AUDIT_ACTIONS.INVOICE_REJECTED,
    leadId: invoice.leadId,
    customerId: invoice.customerId,
    performedBy: req.user._id,
    metadata: {
      invoiceId: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      reason,
    },
  });

  await notifyInvoiceSubmitterReviewed(invoice, {
    title: "Invoice rejected",
    body: `Invoice ${invoice.invoiceNumber} was rejected: ${reason}`,
    priority: "high",
  });

  return success(
    res,
    { invoice: decorateInvoiceForResponse(invoice) },
    "Invoice rejected",
  );
});

exports.getPendingInvoiceApprovals = asyncHandler(async (req, res) => {
  if (req.user.role !== "admin")
    return forbidden(res, "Only admin can view pending approvals");
  const invoices = await Invoice.find({
    status: { $nin: ["sent", "paid", "cancelled"] },
    "approval.status": "pending_approval",
  })
    .populate("createdBy", INVOICE_USER_FIELDS)
    .populate("approval.submittedBy", INVOICE_USER_FIELDS)
    .populate("approval.reviewedBy", INVOICE_USER_FIELDS)
    .populate("approval.history.by", INVOICE_USER_FIELDS)
    .sort({ "approval.submittedAt": 1, createdAt: 1 })
    .lean();

  return success(res, {
    invoices: invoices.map((inv) => decorateInvoiceForResponse(inv)),
  });
});

exports.markAsPaid = asyncHandler(async (req, res) => {
  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) return notFound(res, "Invoice not found");
  if (invoice.status === "paid")
    return badRequest(res, "Invoice is already marked as paid");
  if (invoice.status === "cancelled") {
    return badRequest(res, "Cannot mark a cancelled invoice as paid");
  }

  // Check access for sales role
  if (req.user.role === "sales") {
    const lead = await Lead.findById(invoice.leadId);
    if (!lead || String(lead.assignedSales) !== String(req.user._id)) {
      return forbidden(res, "Access denied");
    }
  }

  persistChargedInvoiceTotals(invoice);
  invoice.status = "paid";
  invoice.paidAt = new Date();
  invoice.paidBy = req.user._id;
  await invoice.save();

  // Auto-update linked payment schedule stage
  if (invoice.paymentScheduleStageId) {
    const PaymentSchedule = require("../../models/PaymentSchedule");
    await PaymentSchedule.findOneAndUpdate(
      { "stages._id": invoice.paymentScheduleStageId },
      {
        $set: {
          "stages.$.status": "paid",
          "stages.$.paidAt": new Date(),
          "stages.$.paidBy": req.user._id,
        },
      },
    );
    await auditService.log({
      type: "invoice",
      action: AUDIT_ACTIONS.PAYMENT_STAGE_PAID,
      leadId: invoice.leadId,
      customerId: invoice.customerId,
      performedBy: req.user._id,
      metadata: {
        stageId: invoice.paymentScheduleStageId,
        invoiceId: invoice._id,
      },
    });
  }

  await auditService.log({
    type: "invoice",
    action: AUDIT_ACTIONS.INVOICE_PAID,
    leadId: invoice.leadId,
    customerId: invoice.customerId,
    performedBy: req.user._id,
    metadata: {
      invoiceNumber: invoice.invoiceNumber,
      totalAmount: invoice.totalAmount,
      paidBy: req.user._id,
      paidByName: req.user.name,
    },
  });

  if (invoice.customerId) {
    await notificationService.notify({
      customerId: invoice.customerId,
      leadId: invoice.leadId,
      title: "Payment received",
      body: `Invoice ${invoice.invoiceNumber} for $${invoice.totalAmount?.toLocaleString() || invoice.totalAmount} has been marked as paid.`,
      type: "payment",
      priority: "low",
      refId: invoice._id,
      refModel: "Invoice",
    });
  }

  return success(
    res,
    { invoice: decorateInvoiceForResponse(invoice) },
    "Invoice marked as paid",
  );
});

// GET /invoices/payment-proofs/pending — queue of customer-submitted receipts awaiting review
exports.getPendingPaymentProofs = asyncHandler(async (req, res) => {
  const filter = { "paymentProof.status": "pending_review" };
  if (req.user.role === "sales") {
    const leadIds = await Lead.find({ assignedSales: req.user._id }).distinct(
      "_id",
    );
    filter.leadId = { $in: leadIds };
  }

  const invoices = await Invoice.find(filter)
    .populate("customerId", "firstName lastName email")
    .populate("leadId", "projectName jobId")
    .sort({ "paymentProof.submittedAt": -1 })
    .lean();

  return success(res, { invoices });
});

// PUT /invoices/:invoiceId/payment-proof/verify — approves the receipt and marks the invoice paid
exports.verifyPaymentProof = asyncHandler(async (req, res) => {
  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) return notFound(res, "Invoice not found");
  if (invoice.paymentProof?.status !== "pending_review")
    return badRequest(res, "No pending receipt to verify for this invoice");

  const allowed = await assertPaymentProofReviewerAccess(invoice, req, res);
  if (!allowed) return;

  invoice.paymentProof.status = "verified";
  invoice.paymentProof.reviewedBy = req.user._id;
  invoice.paymentProof.reviewedAt = new Date();
  invoice.paymentProof.reviewNotes = pickPaymentProofReviewNotes(req.body);

  persistChargedInvoiceTotals(invoice);
  invoice.status = "paid";
  invoice.paidAt = new Date();
  invoice.paidBy = req.user._id;
  await invoice.save();

  if (invoice.paymentScheduleStageId) {
    await PaymentSchedule.findOneAndUpdate(
      { "stages._id": invoice.paymentScheduleStageId },
      {
        $set: {
          "stages.$.status": "paid",
          "stages.$.paidAt": new Date(),
          "stages.$.paidBy": req.user._id,
        },
      },
    );
  }

  await auditService.log({
    type: "invoice",
    action: AUDIT_ACTIONS.PAYMENT_PROOF_VERIFIED,
    leadId: invoice.leadId,
    customerId: invoice.customerId,
    performedBy: req.user._id,
    metadata: { invoiceId: invoice._id },
  });

  if (invoice.customerId) {
    await notifyCustomer({
      customerId: invoice.customerId,
      leadId: invoice.leadId,
      title: "Payment confirmed",
      body: `Your payment for invoice ${invoice.invoiceNumber} was verified. Thank you.`,
      type: "payment",
      priority: "medium",
      refId: invoice._id,
      refModel: "Invoice",
    });
  }

  return success(
    res,
    { invoice: decorateInvoiceForResponse(invoice) },
    "Payment receipt verified — invoice marked as paid",
  );
});

// PUT /invoices/:invoiceId/payment-proof/reject — sends the receipt back, invoice stays unpaid
exports.rejectPaymentProof = asyncHandler(async (req, res) => {
  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) return notFound(res, "Invoice not found");
  if (invoice.paymentProof?.status !== "pending_review")
    return badRequest(res, "No pending receipt to reject for this invoice");

  const allowed = await assertPaymentProofReviewerAccess(invoice, req, res);
  if (!allowed) return;

  invoice.paymentProof.status = "rejected";
  invoice.paymentProof.reviewedBy = req.user._id;
  invoice.paymentProof.reviewedAt = new Date();
  invoice.paymentProof.reviewNotes = pickPaymentProofReviewNotes(req.body);
  await invoice.save();

  await auditService.log({
    type: "invoice",
    action: AUDIT_ACTIONS.PAYMENT_PROOF_REJECTED,
    leadId: invoice.leadId,
    customerId: invoice.customerId,
    performedBy: req.user._id,
    metadata: { invoiceId: invoice._id, reason: req.body.reviewNotes },
  });

  const reviewNotes = pickPaymentProofReviewNotes(req.body);
  if (invoice.customerId) {
    await notifyCustomer({
      customerId: invoice.customerId,
      leadId: invoice.leadId,
      title: "Payment proof needs update",
      body: `Invoice ${invoice.invoiceNumber}: we could not verify your receipt${reviewNotes ? ` — ${reviewNotes}` : ''}. Please resubmit.`,
      type: "payment",
      priority: "high",
      refId: invoice._id,
      refModel: "Invoice",
    });
  }

  return success(
    res,
    { invoice: decorateInvoiceForResponse(invoice) },
    "Payment receipt rejected — customer can resubmit",
  );
});

exports.getLeadInvoices = asyncHandler(async (req, res) => {
  const { leadId } = req.params;
  const dateFilter = buildDateFilter(req.query);

  const invoices = await Invoice.find({ leadId, ...dateFilter })
    .populate("createdBy", INVOICE_USER_FIELDS)
    .populate("paidBy", INVOICE_USER_FIELDS)
    .populate("approval.submittedBy", INVOICE_USER_FIELDS)
    .populate("approval.reviewedBy", INVOICE_USER_FIELDS)
    .populate("approval.history.by", INVOICE_USER_FIELDS)
    .sort({ createdAt: -1 })
    .lean();

  return success(res, {
    invoices: invoices.map((inv) => decorateInvoiceForResponse(inv)),
  });
});

exports.getInvoiceStats = asyncHandler(async (req, res) => {
  const { leadId } = req.query;
  const scopedLeadIds = await getScopedLeadIds(req.user);
  const filter = { status: { $ne: "cancelled" } };

  if (scopedLeadIds !== null) {
    filter.leadId = { $in: scopedLeadIds };
  }

  // ← leadId param aaye toh override karo global filter
  if (leadId) {
    filter.leadId = leadId;
  }

  const invoices = await Invoice.find(filter)
    .select("status totalAmount dueDate date daysToPay subtotal markupTotal discount tax lineItems.taxAmount")
    .lean();

  const now = new Date();
  let totalAmount = 0;
  let totalPaid = 0;
  let totalUnpaid = 0;
  let overdue = 0;

  for (const inv of invoices) {
    const amt = toFiniteNumber(computeChargedInvoiceTotals(inv).totalAmount, 0);
    totalAmount += amt;
    if (inv.status === "paid") {
      totalPaid += amt;
    } else if (isInvoiceOverdue(inv, now)) {
      overdue += amt;
    } else if (["draft", "sent"].includes(inv.status)) {
      totalUnpaid += amt;
    }
  }

  return success(res, { totalAmount, totalPaid, totalUnpaid, overdue });
});

exports.listInvoices = asyncHandler(async (req, res) => {
  const {
    status,
    approvalStatus,
    leadId,
    search,
    page = 1,
    limit = 20,
    pending,
  } = req.query;
  const parsedPage = Math.max(1, Number(page) || 1);
  const parsedLimit = Math.min(Math.max(1, Number(limit) || 20), 100);
  const skip = (parsedPage - 1) * parsedLimit;

  let resolvedStatus = status ? String(status).trim().toLowerCase() : undefined;
  let resolvedApprovalStatus = approvalStatus
    ? String(approvalStatus).trim().toLowerCase()
    : undefined;
  const pendingOnly = toBooleanQuery(pending);

  if (PENDING_APPROVAL_ALIASES.includes(resolvedStatus)) {
    resolvedApprovalStatus = resolvedApprovalStatus || "pending_approval";
    resolvedStatus = undefined;
  }
  if (resolvedApprovalStatus === "pending") {
    resolvedApprovalStatus = "pending_approval";
  }
  if (pendingOnly) {
    resolvedApprovalStatus = "pending_approval";
    resolvedStatus = undefined;
  }

  // Backward compatibility:
  // some clients send approval workflow values in `status`.
  if (
    resolvedStatus &&
    !INVOICE_STATUSES.includes(resolvedStatus) &&
    APPROVAL_STATUSES.includes(resolvedStatus)
  ) {
    resolvedApprovalStatus = resolvedApprovalStatus || resolvedStatus;
    resolvedStatus = undefined;
  }

  if (resolvedStatus && !INVOICE_STATUSES.includes(resolvedStatus)) {
    return badRequest(
      res,
      `Invalid status. Use: ${INVOICE_STATUSES.join(", ")}`,
    );
  }
  if (
    resolvedApprovalStatus &&
    !APPROVAL_STATUSES.includes(resolvedApprovalStatus)
  ) {
    return badRequest(
      res,
      `Invalid approvalStatus. Use: ${APPROVAL_STATUSES.join(", ")}`,
    );
  }

  const { leadIds } = await resolveInvoiceLeadIds(req.user, { search, leadId });
  const filter = { ...buildDateFilter(req.query, "createdAt") };
  if (resolvedStatus) filter.status = resolvedStatus;
  if (resolvedApprovalStatus)
    filter["approval.status"] = resolvedApprovalStatus;
  if (pendingOnly) filter.status = { $nin: ["sent", "paid", "cancelled"] };

  if (leadIds !== null) {
    if (leadIds.length === 0) {
      return success(res, {
        invoices: [],
        total: 0,
        page: parsedPage,
        limit: parsedLimit,
      });
    }
    filter.leadId = { $in: leadIds };
  }

  const [invoices, total] = await Promise.all([
    Invoice.find(filter)
      .populate("createdBy", INVOICE_USER_FIELDS)
      .populate("paidBy", INVOICE_USER_FIELDS)
      .populate("approval.submittedBy", INVOICE_USER_FIELDS)
      .populate("approval.reviewedBy", INVOICE_USER_FIELDS)
      .populate("approval.history.by", INVOICE_USER_FIELDS)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parsedLimit)
      .lean(),
    Invoice.countDocuments(filter),
  ]);

  const leadIdSet = new Set(invoices.map((i) => String(i.leadId)));
  const leadRows = leadIdSet.size
    ? await Lead.find({ _id: { $in: [...leadIdSet] } })
        .select("_id projectName")
        .lean()
    : [];
  const projectNameByLead = Object.fromEntries(
    leadRows.map((l) => [String(l._id), l.projectName || ""]),
  );

  const rows = invoices.map((inv) => ({
    invoiceNumber: inv.invoiceNumber,
    projectName: projectNameByLead[String(inv.leadId)] || "",
    dueDate: inv.dueDate,
    amount: computeChargedInvoiceTotals(inv).totalAmount,
    status: inv.status,
    approvalStatus: inv.approval?.status || "not_submitted",
    workflowStatus: getWorkflowStatus(inv),
    invoiceStatus: getUnifiedInvoiceStatus(inv),
    paymentStatus: inv.status,
    invoice: decorateInvoiceForResponse(inv),
  }));

  return success(res, {
    invoices: rows,
    total,
    page: parsedPage,
    limit: parsedLimit,
  });
});

exports.exportInvoices = asyncHandler(async (req, res) => {
  const {
    format = "excel",
    status,
    approvalStatus,
    leadId,
    search,
    pending,
  } = req.query;

  let resolvedStatus = status ? String(status).trim().toLowerCase() : undefined;
  let resolvedApprovalStatus = approvalStatus
    ? String(approvalStatus).trim().toLowerCase()
    : undefined;
  const pendingOnly = toBooleanQuery(pending);

  if (PENDING_APPROVAL_ALIASES.includes(resolvedStatus)) {
    resolvedApprovalStatus = resolvedApprovalStatus || "pending_approval";
    resolvedStatus = undefined;
  }
  if (resolvedApprovalStatus === "pending") {
    resolvedApprovalStatus = "pending_approval";
  }
  if (pendingOnly) {
    resolvedApprovalStatus = "pending_approval";
    resolvedStatus = undefined;
  }

  if (
    resolvedStatus &&
    !INVOICE_STATUSES.includes(resolvedStatus) &&
    APPROVAL_STATUSES.includes(resolvedStatus)
  ) {
    resolvedApprovalStatus = resolvedApprovalStatus || resolvedStatus;
    resolvedStatus = undefined;
  }

  if (resolvedStatus && !INVOICE_STATUSES.includes(resolvedStatus)) {
    return badRequest(
      res,
      `Invalid status. Use: ${INVOICE_STATUSES.join(", ")}`,
    );
  }
  if (
    resolvedApprovalStatus &&
    !APPROVAL_STATUSES.includes(resolvedApprovalStatus)
  ) {
    return badRequest(
      res,
      `Invalid approvalStatus. Use: ${APPROVAL_STATUSES.join(", ")}`,
    );
  }

  // ✅ Same filter logic as listInvoices (no pagination)
  const { leadIds } = await resolveInvoiceLeadIds(req.user, { search, leadId });
  const filter = { ...buildDateFilter(req.query, "createdAt") };
  if (resolvedStatus) filter.status = resolvedStatus;
  if (resolvedApprovalStatus)
    filter["approval.status"] = resolvedApprovalStatus;
  if (pendingOnly) filter.status = { $nin: ["sent", "paid", "cancelled"] };

  if (leadIds !== null) {
    if (leadIds.length === 0) {
      return badRequest(res, "No matching invoices found to export");
    }
    filter.leadId = { $in: leadIds };
  }

  const invoices = await Invoice.find(filter)
    .populate("customerId", "firstName lastName email")
    .populate("createdBy", "name email")
    .sort({ createdAt: -1 })
    .lean();

  // Attach projectName same as listInvoices
  const leadIdSet = new Set(invoices.map((i) => String(i.leadId)));
  const leadRows = leadIdSet.size
    ? await Lead.find({ _id: { $in: [...leadIdSet] } })
        .select("_id projectName")
        .lean()
    : [];
  const projectNameByLead = Object.fromEntries(
    leadRows.map((l) => [String(l._id), l.projectName || ""]),
  );

  const rows = invoices.map((inv) => ({
    ...inv,
    ...computeChargedInvoiceTotals(inv),
    projectName: projectNameByLead[String(inv.leadId)] || "—",
  }));

  if (format === "pdf") {
    const buffer = await generateInvoiceListPdf(rows);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="invoices.pdf"');
    return res.send(buffer);
  }

  const buffer = await generateInvoiceListExcel(rows);
  res.setHeader(
    "Content-Type",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  res.setHeader("Content-Disposition", 'attachment; filename="invoices.xlsx"');
  return res.send(buffer);
});
