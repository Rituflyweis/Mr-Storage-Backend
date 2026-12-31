const Quotation = require("../../models/Quotation");
const EstimateQuote = require("../../models/EstimateQuote");
const CustomQuote = require("../../models/CustomQuote");
const { resolveCompanyKey, getCompanyInfo } = require("../../services/quoting/companyInfo");
const QuoteSummary = require("../../models/QuoteSummary");
const Lead = require("../../models/Lead");
const Customer = require("../../models/Customer");
const mailer = require("../../services/email/mailer");
const quoteSummaryService = require("../../services/ai/quoteSummary.service");
const auditService = require("../../services/audit.service");
const generateQuoteNumber = require("../../utils/generateQuoteNumber");
const {
  generateAssembledHtml,
  generateQuotePdf: generateAssembledQuotePdf,
} = require("../../services/quoting/quoteDocumentGenerator");
const { parseBuildingSize } = require("../../utils/buildingSize.util");
const {
  success,
  created,
  notFound,
  badRequest,
  forbidden,
  error,
} = require("../../utils/apiResponse");
const {
  toNumber,
  resolveEstimateGrandTotal,
  mapQuotationToDocumentPayload,
} = require("../../utils/quotationDocumentPayload");
const {
  findActiveEmailSendJob,
  queueEmailSendJob,
} = require("../../services/email/emailSendJob.service");
const asyncHandler = require("../../utils/asyncHandler");
const { buildDateFilter } = require("../../utils/dateRange");
const { AUDIT_ACTIONS, LIFECYCLE_STAGES } = require("../../config/constants");
const { resolveOutboundRecipients } = require("../../utils/outboundEmail");
const {
  notifyAdminsApprovalRequest,
  notifySubmitterOutcome,
} = require("../../utils/staffRequestNotifications.util");
const { finalizeLinkedEstimateIfDraft } = require("../../services/quoting/finalizeEstimateFromQuotation");
const QUOTATION_APPROVAL_STATUSES = ["not_submitted", "pending_approval", "approved", "rejected"];
const QUOTATION_STATUS_FILTERS = ["draft", "pending", "pending_approval", "approved", "rejected", "sent", "accepted"];
const QUOTATION_SORT_VALUES = ["latest", "oldest"];
const QUOTATION_DOCUMENT_SECTIONS = ["quote", "sow", "contract", "drawings"];
const QUOTATION_USER_FIELDS = "name email role";
const QUOTATION_STATUS_LABELS = {
  draft: "Draft",
  sent: "Pending Approval",
  accepted: "Approved",
  rejected: "Rejected",
};

const QUOTATION_CUSTOMER_FIELDS = "firstName lastName email company phone";
const QUOTATION_LEAD_FIELDS = "jobId projectName buildingType customerId";

const populateQuotationUsers = (query) =>
  query
    .populate("createdBy", QUOTATION_USER_FIELDS)
    .populate("customerId", QUOTATION_CUSTOMER_FIELDS)
    .populate("leadId", QUOTATION_LEAD_FIELDS)
    .populate("approval.submittedBy", QUOTATION_USER_FIELDS)
    .populate("approval.reviewedBy", QUOTATION_USER_FIELDS)
    .populate("approval.history.by", QUOTATION_USER_FIELDS);

// Server-side auto-calculations per spec (admin_panel_sales_panel_v2.md lines 604-609).
// Never trust client values for these fields.
const computeQuotePricing = (src) => {
  const width = Number(src.width) || 0;
  const length = Number(src.length) || 0;
  const materialCost = Number(src.materialCost) || 0;
  const freightCost = Number(src.freightCost) || 0;
  const markupPercent = Number(src.markupPercent) || 0;

  const totalArea = width * length;
  const totalCOGS = materialCost + freightCost;
  const markupValue = (totalCOGS * markupPercent) / 100;
  const finalPrice = totalCOGS + markupValue;
  const psf = totalArea > 0 ? finalPrice / totalArea : null;

  return {
    totalArea: totalArea || null,
    totalCOGS,
    markupValue,
    finalPrice,
    psf,
  };
};

const extractRefId = (raw) => {
  if (!raw) return "";
  if (typeof raw === "string") return raw;
  if (typeof raw === "object") {
    if (raw._id) return String(raw._id);
    if (typeof raw.toHexString === "function") return raw.toHexString();
  }
  return String(raw);
};

// Sales can only act on their assigned leads
const checkLeadAccess = async (leadId, user) => {
  const lead = await Lead.findById(extractRefId(leadId) || leadId);
  if (!lead) return { error: "Lead not found", code: 404 };
  if (
    user.role === "sales" &&
    String(lead.assignedSales) !== String(user._id)
  ) {
    return { error: "Access denied", code: 403 };
  }
  return { lead };
};

const ensureApprovalState = (quotation) => {
  if (!quotation.approval) quotation.approval = {};
  if (!quotation.approval.status) quotation.approval.status = "not_submitted";
  if (!Array.isArray(quotation.approval.history)) quotation.approval.history = [];
};

const pushApprovalHistory = (
  quotation,
  { status, note = "", by = null, at = new Date(), versionNumber = null }
) => {
  ensureApprovalState(quotation);
  quotation.approval.history.push({
    status,
    note,
    by,
    at,
    versionNumber: versionNumber != null ? versionNumber : Number(quotation.versionNumber || 1),
  });
};

const buildApprovalRequests = (quotation) => {
  const history = Array.isArray(quotation.approval?.history) ? quotation.approval.history : [];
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
    const versionNumber = event?.versionNumber != null ? event.versionNumber : null;
    if (status === "pending_approval") {
      closeOpen("cancelled", event);
      open = {
        status: "pending_approval",
        versionNumber,
        revision: versionNumber,
        submittedAt: event.at || null,
        submittedBy: event.by || null,
        note: event.note || "",
        current: true,
      };
    } else if (status === "cancelled" || status === "not_submitted") {
      closeOpen("cancelled", event);
    } else if (status === "approved" || status === "rejected" || status === "sent") {
      closeOpen(status, event);
    }
  }

  if (open) {
    const currentApproval = quotation.approval?.status || "not_submitted";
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

const applyApprovalDecorators = (quotation) => {
  if (!quotation) return quotation;
  quotation.approvalStatus = quotation.approval?.status || "not_submitted";
  quotation.workflowStatus = getWorkflowStatus(quotation);
  quotation.approvalRequests = [...buildApprovalRequests(quotation)].reverse();
  if (quotation.approval) {
    quotation.approval.history = [...(quotation.approval.history || [])].reverse();
  }
  return quotation;
};

const EDITABLE_QUOTATION_STATUSES = ["draft", "sent"];

/**
 * After sales edits estimate/quotation: cancel any open approval and return to
 * not_submitted so FE shows "Send for Approval" again (manual submit only).
 * Aligns with invoice edit → not_submitted + POST submit-approval.
 */
const applyVersionedApprovalOnQuotationEdit = (
  quotation,
  user,
  { sourceLabel = "quotation edit" } = {}
) => {
  const prevVersion = Number(quotation.versionNumber || 1);
  const wasSent = quotation.status === "sent";
  quotation.versionNumber = prevVersion + 1;
  ensureApprovalState(quotation);
  const prevApproval = quotation.approval.status;

  if (prevApproval === "pending_approval") {
    pushApprovalHistory(quotation, {
      status: "cancelled",
      note: `Previous approval request cancelled after ${sourceLabel} (version ${prevVersion})`,
      by: user._id,
      versionNumber: prevVersion,
    });
  } else if (["approved", "rejected"].includes(prevApproval)) {
    pushApprovalHistory(quotation, {
      status: "cancelled",
      note: `Previous ${prevApproval} approval superseded after ${sourceLabel} (version ${prevVersion})`,
      by: user._id,
      versionNumber: prevVersion,
    });
  }

  if (wasSent) {
    quotation.status = "draft";
  }

  quotation.approval.status = "not_submitted";
  quotation.approval.submittedBy = null;
  quotation.approval.submittedAt = null;
  quotation.approval.reviewedBy = null;
  quotation.approval.reviewedAt = null;
  quotation.approval.rejectionReason = "";
  quotation.approval.approvedVersionNumber = null;
  pushApprovalHistory(quotation, {
    status: "not_submitted",
    note: wasSent
      ? `Quotation reopened as draft after ${sourceLabel} — click Send for Approval (version ${quotation.versionNumber})`
      : `Quotation updated after ${sourceLabel} — click Send for Approval (version ${quotation.versionNumber})`,
    by: user._id,
    versionNumber: quotation.versionNumber,
  });

  return {
    autoSubmittedForApproval: false,
    requiresSubmitForApproval: true,
    replacedPendingApproval: prevApproval === "pending_approval",
    reopenedFromSent: wasSent,
    prevApproval,
  };
};

const assertQuotationReadyToSend = (quotation) => {
  ensureApprovalState(quotation);
  if (quotation.approval.status !== "approved") {
    return "Quotation must be approved by admin before sending";
  }
  if (
    quotation.approval.approvedVersionNumber != null &&
    Number(quotation.approval.approvedVersionNumber) !== Number(quotation.versionNumber || 1)
  ) {
    return "Quotation was edited after approval. Please resubmit for admin approval.";
  }
  return null;
};

const applyQuotationSentFields = (quotation, {
  sendMethod,
  sentTo = "",
  sentCc = [],
  sentMessage = "",
  sentAt = new Date(),
} = {}) => {
  quotation.status = "sent";
  quotation.sentAt = sentAt;
  quotation.sendMethod = sendMethod;
  quotation.sentTo = sentTo || "";
  quotation.sentCc = Array.isArray(sentCc) ? sentCc : [];
  quotation.sentMessage = sentMessage || "";
};

const advanceLeadToProposalSent = async (leadId, userId) => {
  const leadForStage = await Lead.findById(leadId).lean();
  if (!leadForStage) return;
  const targetIdx = LIFECYCLE_STAGES.indexOf("proposal_sent");
  const currentIdx = LIFECYCLE_STAGES.indexOf(leadForStage.lifecycleStatus);
  if (targetIdx > currentIdx) {
    await Lead.findByIdAndUpdate(leadId, {
      lifecycleStatus: "proposal_sent",
      $push: {
        lifecycleHistory: {
          stage: "proposal_sent",
          changedAt: new Date(),
          changedBy: userId,
        },
      },
    });
  }
};

/**
 * Single FE status for badges/CTAs.
 * Client outcomes (quotation.status accepted|rejected) win over admin approval,
 * then sent, then approval pipeline, else draft.
 * Admin vs client reject are separate enums (admin_rejected | client_rejected).
 */
const getWorkflowStatus = (quotation) => {
  if (!quotation) return null;
  const docStatus = quotation.status || "draft";
  // Customer portal accept / reject (after send)
  if (docStatus === "accepted") return "accepted";
  if (docStatus === "rejected") return "client_rejected";
  if (docStatus === "sent") return "sent";

  const approvalStatus = quotation.approval?.status || "not_submitted";
  if (approvalStatus === "pending_approval") return "pending_approval";
  if (approvalStatus === "approved") return "approved";
  // Admin rejected before send (document usually still draft)
  if (approvalStatus === "rejected") return "admin_rejected";
  return "draft";
};

/** Shared by estimate sync / deposit / milestones quotationSync payloads. */
exports.getWorkflowStatus = getWorkflowStatus;

const toBoolean = (value, fallback = false) => {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "y"].includes(normalized)) return true;
  if (["0", "false", "no", "n"].includes(normalized)) return false;
  return fallback;
};

const mapEstimateSummary = (estimate) => {
  if (!estimate) return null;
  return {
    _id: estimate._id,
    leadId: estimate.leadId || null,
    status: estimate.status || "draft",
    jobType: estimate.jobType || "",
    squareFootage: toNumber(estimate.squareFootage, 0),
    grandTotal: resolveEstimateGrandTotal(estimate),
    updatedAt: estimate.updatedAt || estimate.createdAt || null,
  };
};

const mapCustomQuoteSummary = (customQuote) => {
  if (!customQuote) return null;
  return {
    _id: customQuote._id,
    leadId: customQuote.leadId || null,
    status: customQuote.status || "Draft",
    jobType: "Custom",
    size: customQuote.size || "",
    grandTotal: toNumber(customQuote.sell, 0),
    updatedAt: customQuote.updatedAt || customQuote.createdAt || null,
  };
};

const customQuoteAccessFilter = (user, id) => {
  const filter = { _id: id };
  if (user.role === "sales") filter.createdBy = user._id;
  return filter;
};

const buildQuotationDocumentMeta = (quotation = {}, estimate = null) => {
  const quotationId = quotation?._id || null;
  const estimateId = quotation.sourceEstimateId || estimate?._id || null;
  const customQuoteId = quotation.sourceCustomQuoteId || null;
  let previewEndpoint = quotationId
    ? `/api/quotations/${quotationId}/pdf?format=html`
    : null;
  if (customQuoteId) {
    previewEndpoint = `/api/sales/custom-quotes/${customQuoteId}/preview`;
  }
  const pdfEndpoint = quotationId ? `/api/quotations/${quotationId}/pdf` : null;
  const hasPricingData = Boolean(
    customQuoteId ||
      estimate?.pricingResult ||
      estimate?.fullQuoteResult?.pricing ||
      estimate?.storagePricingResult
  );
  return {
    source: customQuoteId ? "custom_quote" : estimateId ? "estimate" : "quotation",
    sourceEstimateId: estimateId || null,
    sourceCustomQuoteId: customQuoteId || null,
    hasPricingData,
    previewEndpoint,
    pdfEndpoint,
    defaultSections: customQuoteId ? ["quote"] : ["quote", "sow", "contract", "drawings"],
  };
};

const buildQuotationPdfLink = (quotation = {}, estimate = null) => {
  if (!quotation?._id) return null;
  return `/api/quotations/${quotation._id}/pdf`;
};

const buildQuotationHtmlPreviewLink = (quotation = {}) => {
  if (!quotation?._id) return null;
  return `/api/quotations/${quotation._id}/pdf?format=html`;
};

const parsePdfSections = (sectionsRaw) => {
  if (!sectionsRaw) return QUOTATION_DOCUMENT_SECTIONS;
  const values = String(sectionsRaw)
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  const unique = [...new Set(values)].filter((s) => QUOTATION_DOCUMENT_SECTIONS.includes(s));
  return unique.length ? unique : QUOTATION_DOCUMENT_SECTIONS;
};

const customerIdOf = (quotation = {}) => extractRefId(quotation.customerId);

const leadIdOf = (quotation = {}) => extractRefId(quotation.leadId);

const customerDisplayName = (customer = {}) =>
  [customer.firstName, customer.lastName].filter(Boolean).join(" ").trim()
  || String(customer.company || "").trim();

const isPopulatedRef = (raw) =>
  Boolean(
    raw &&
      typeof raw === "object" &&
      typeof raw.toHexString !== "function" &&
      (raw._id || raw.firstName || raw.email || raw.jobId || raw.projectName)
  );

const attachCustomerEmails = async (quotations) => {
  const rows = Array.isArray(quotations) ? quotations : [quotations];
  const customerIds = [
    ...new Set(rows.map(customerIdOf).filter(Boolean)),
  ];
  const leadIds = [
    ...new Set(rows.map(leadIdOf).filter(Boolean)),
  ];

  const needsCustomerLookup = rows.some((row) => row && customerIdOf(row) && !isPopulatedRef(row.customerId));
  const needsLeadLookup = rows.some((row) => row && leadIdOf(row) && !isPopulatedRef(row.leadId));

  const [customers, leads] = await Promise.all([
    needsCustomerLookup && customerIds.length
      ? Customer.find({ _id: { $in: customerIds } }).select(QUOTATION_CUSTOMER_FIELDS).lean()
      : Promise.resolve([]),
    needsLeadLookup && leadIds.length
      ? Lead.find({ _id: { $in: leadIds } }).select(QUOTATION_LEAD_FIELDS).lean()
      : Promise.resolve([]),
  ]);
  const customerById = new Map(customers.map((customer) => [String(customer._id), customer]));
  const leadById = new Map(leads.map((lead) => [String(lead._id), lead]));

  rows.forEach((row) => {
    if (!row) return;
    const populatedCustomer = isPopulatedRef(row.customerId) ? row.customerId : null;
    const populatedLead = isPopulatedRef(row.leadId) ? row.leadId : null;
    const customer = populatedCustomer || customerById.get(customerIdOf(row)) || {};
    const lead = populatedLead || leadById.get(leadIdOf(row)) || {};
    const customerEmail = String(customer.email || row.customerEmail || "").trim();
    const customerName = customerDisplayName(customer) || String(row.companyName || "").trim();
    const projectName = String(lead.projectName || row.companyName || "").trim();
    const jobId = String(lead.jobId || "").trim();

    row.customerName = customerName;
    row.customerEmail = customerEmail;
    row.defaultToEmail = customerEmail;
    row.projectName = projectName;
    row.jobId = jobId;
    row.projectId = jobId;
    if (!row.buildingType && lead.buildingType) row.buildingType = lead.buildingType;
    if (customer._id) {
      row.customer = {
        _id: customer._id,
        firstName: customer.firstName || "",
        lastName: customer.lastName || "",
        email: customerEmail,
        company: customer.company || "",
        phone: customer.phone || null,
      };
    }
  });
  return quotations;
};

const decorateQuotationResponse = async (
  quotationLike,
  { includeEstimate = false, includeDocuments = false } = {}
) => {
  if (!quotationLike) return null;
  const quotation =
    typeof quotationLike.toObject === "function"
      ? quotationLike.toObject()
      : { ...quotationLike };

  applyApprovalDecorators(quotation);

  let estimate = null;
  let customQuote = null;
  if (includeEstimate && quotation.sourceEstimateId) {
    estimate = await EstimateQuote.findById(quotation.sourceEstimateId)
      .select(
        "_id leadId status jobType squareFootage totalSell pricingResult fullQuoteResult storagePricingResult updatedAt createdAt"
      )
      .lean();
  }
  if (includeEstimate && quotation.sourceCustomQuoteId) {
    customQuote = await CustomQuote.findById(quotation.sourceCustomQuoteId)
      .select("_id leadId status size sell updatedAt createdAt customer location")
      .lean();
  }

  if (includeEstimate) {
    quotation.sourceEstimate = mapEstimateSummary(estimate);
    quotation.sourceCustomQuote = mapCustomQuoteSummary(customQuote);
    quotation.quoteKind = customQuote ? "custom" : estimate ? "estimate" : null;
  }

  if (includeDocuments) {
    quotation.documentMeta = buildQuotationDocumentMeta(quotation, estimate);
  }
  quotation.pdfLink = buildQuotationPdfLink(quotation, estimate);
  quotation.htmlPreviewLink = buildQuotationHtmlPreviewLink(quotation);
  await attachCustomerEmails(quotation);

  return quotation;
};

const mapEstimateToQuotationPayload = (estimate = {}, lead, reqUser) => {
  const sqft = toNumber(estimate.squareFootage, 0);
  const materialCost = toNumber(estimate.materialCost, 0);
  const freightCost = toNumber(estimate.freightCost, 0);
  const totalCOGS = toNumber(estimate.totalCOGS, materialCost + freightCost);
  const finalPrice = resolveEstimateGrandTotal(estimate);
  const markupValue = Math.max(0, finalPrice - totalCOGS);
  const markupPercent = totalCOGS > 0 ? Number(((markupValue / totalCOGS) * 100).toFixed(2)) : 0;

  const includedMaterials = Array.isArray(estimate.weightByCategory)
    ? estimate.weightByCategory.map((row = {}) => ({
        name: row.category || "",
        description: row.notes || "",
        quantity: toNumber(row.weightLbs, 0),
      }))
    : [];

  const optionalAddOns = [];
  const concreteSell = toNumber(estimate.concreteAddon?.totSell, 0);
  if (concreteSell > 0) {
    optionalAddOns.push({
      name: "Concrete Add-on",
      description: "Imported from estimate concrete add-on",
      price: concreteSell,
    });
  }
  const insulationSell = toNumber(estimate.insulationAddon?.totSell, 0);
  if (insulationSell > 0) {
    optionalAddOns.push({
      name: "Insulation Add-on",
      description: "Imported from estimate insulation add-on",
      price: insulationSell,
    });
  }

  return {
    sourceEstimateId: estimate._id,
    leadId: lead._id,
    customerId: lead.customerId,
    createdBy: reqUser._id,
    proposalDate: estimate.quoteDate || new Date(),
    preparedBy: reqUser.name || "",
    companyName: estimate.leadCompanyName || "",
    location: estimate.cityStateZip || "",
    companyBrand: resolveCompanyKey(estimate.companyBrand) || resolveCompanyKey(estimate.company) || null,
    buildingType: estimate.jobType || "",
    sqft: sqft > 0 ? String(sqft) : "",
    totalArea: sqft > 0 ? sqft : null,
    specialNote: estimate.additionalInfo || "",
    clientNotes: estimate.additionalInfo || "",
    exclusions: Array.isArray(estimate.exclusions) ? estimate.exclusions : [],
    includedMaterials,
    optionalAddOns,
    materialCost,
    freightCost,
    totalCOGS,
    markupPercent,
    markupValue,
    basePrice: finalPrice,
    maxPrice: finalPrice,
    finalPrice,
    psf: sqft > 0 ? Number((finalPrice / sqft).toFixed(2)) : null,
    approval:
      reqUser.role === "sales"
        ? {
            status: "not_submitted",
            history: [
              {
                status: "not_submitted",
                note: "Quotation created from estimate — click Send for Approval",
                by: reqUser._id,
                at: new Date(),
                versionNumber: 1,
              },
            ],
          }
        : {
            status: "approved",
            reviewedBy: reqUser._id,
            reviewedAt: new Date(),
            approvedVersionNumber: 1,
            history: [
              {
                status: "approved",
                note: "Admin-created quotation auto-approved from estimate",
                by: reqUser._id,
                at: new Date(),
                versionNumber: 1,
              },
            ],
          },
  };
};

const mapCustomQuoteToQuotationPayload = (customQuote = {}, lead, reqUser) => {
  const materialCost = toNumber(customQuote.matCost, 0);
  const freightCost = toNumber(customQuote.freight, 0);
  const laborCost = toNumber(customQuote.laborCost, 0);
  const totalCOGS = toNumber(customQuote.totalCost, materialCost + freightCost + laborCost);
  const finalPrice = toNumber(customQuote.sell, 0);
  const markupValue = Math.max(0, finalPrice - totalCOGS);
  const markupPercent =
    totalCOGS > 0 ? Number(((markupValue / totalCOGS) * 100).toFixed(2)) : toNumber(customQuote.marginPct, 0);

  const inclusions = Array.isArray(customQuote.inclusions) ? customQuote.inclusions : [];
  const includedMaterials = inclusions.map((line) => ({
    name: String(line || "").trim(),
    description: customQuote.scope ? `Scope: ${customQuote.scope}` : "",
    quantity: 1,
  }));

  const expDays = toNumber(customQuote.expDays, 15);
  // Custom quotes store size as free text ("30x150x10"); derive area and $/SF from it.
  const parsedSize = parseBuildingSize(customQuote.size);
  const area = parsedSize.area > 0 ? parsedSize.area : null;

  return {
    sourceEstimateId: null,
    sourceCustomQuoteId: customQuote._id,
    leadId: lead._id,
    customerId: lead.customerId,
    createdBy: reqUser._id,
    proposalDate: new Date(),
    preparedBy: reqUser.name || customQuote.employeeName || "",
    companyName: customQuote.customer || "",
    location: customQuote.location || "",
    companyBrand: resolveCompanyKey(customQuote.company) || null,
    buildingType: "Custom",
    sqft: String(customQuote.size || "").trim(),
    width: parsedSize.width,
    length: parsedSize.length,
    height: parsedSize.height,
    totalArea: area,
    psf: area ? Number((finalPrice / area).toFixed(2)) : null,
    specialNote: customQuote.additional || "",
    clientNotes: customQuote.additional || "",
    exclusions: Array.isArray(customQuote.exclusions) ? customQuote.exclusions : [],
    includedMaterials,
    includedComponents: inclusions,
    optionalAddOns: [],
    materialCost,
    freightCost,
    shippingCost: freightCost,
    totalCOGS,
    markupPercent,
    markupValue,
    margin: toNumber(customQuote.profPct, customQuote.marginPct),
    basePrice: finalPrice,
    maxPrice: finalPrice,
    finalPrice,
    validity: expDays > 0 ? `${expDays} days` : "",
    validTill:
      expDays > 0
        ? new Date(Date.now() + expDays * 24 * 60 * 60 * 1000)
        : null,
    approval:
      reqUser.role === "sales"
        ? {
            status: "not_submitted",
            history: [
              {
                status: "not_submitted",
                note: "Quotation created from custom quote — click Send for Approval",
                by: reqUser._id,
                at: new Date(),
                versionNumber: 1,
              },
            ],
          }
        : {
            status: "approved",
            reviewedBy: reqUser._id,
            reviewedAt: new Date(),
            approvedVersionNumber: 1,
            history: [
              {
                status: "approved",
                note: "Admin-created quotation auto-approved from custom quote",
                by: reqUser._id,
                at: new Date(),
                versionNumber: 1,
              },
            ],
          },
  };
};

const ESTIMATE_SYNC_SKIP_KEYS = new Set([
  "sourceEstimateId",
  "sourceCustomQuoteId",
  "leadId",
  "customerId",
  "createdBy",
  "approval",
]);

const applyEstimateMappedFieldsToQuotation = (quotation, estimate, reqUser) => {
  const payload = mapEstimateToQuotationPayload(
    typeof estimate.toObject === "function" ? estimate.toObject() : estimate,
    { _id: quotation.leadId, customerId: quotation.customerId },
    reqUser
  );
  for (const [key, value] of Object.entries(payload)) {
    if (ESTIMATE_SYNC_SKIP_KEYS.has(key)) continue;
    quotation[key] = value;
  }
};

exports.syncLinkedQuotationFromUpdatedEstimate = async ({ estimate, user } = {}) => {
  const withStatus = (payload) => ({
    ...payload,
    approvalStatus: payload.quotation?.approval?.status || null,
    workflowStatus: getWorkflowStatus(payload.quotation),
  });

  if (!estimate?._id) {
    return withStatus({ synced: false, skippedReason: "missing_estimate", quotation: null });
  }
  const quotation = await Quotation.findOne({ sourceEstimateId: estimate._id }).sort({
    createdAt: -1,
  });
  if (!quotation) {
    return withStatus({ synced: false, skippedReason: "not_converted", quotation: null });
  }
  if (!EDITABLE_QUOTATION_STATUSES.includes(quotation.status)) {
    return withStatus({ synced: false, skippedReason: "quotation_not_editable", quotation });
  }

  const prevBasePrice = quotation.basePrice;
  applyEstimateMappedFieldsToQuotation(quotation, estimate, user);
  const approvalChange = applyVersionedApprovalOnQuotationEdit(quotation, user, {
    sourceLabel: "estimate update",
  });
  await quotation.save();

  if (quotation.finalPrice !== prevBasePrice || quotation.basePrice !== prevBasePrice) {
    await Lead.findByIdAndUpdate(quotation.leadId, {
      quoteValue: quotation.finalPrice || quotation.basePrice || 0,
    });
  }

  await auditService.log({
    type: "quotation",
    action: AUDIT_ACTIONS.QUOTATION_EDITED,
    leadId: quotation.leadId,
    customerId: quotation.customerId,
    performedBy: user._id,
    metadata: {
      quotationId: quotation._id,
      versionNumber: quotation.versionNumber,
      approvalStatus: quotation.approval?.status || "not_submitted",
      source: "estimate_update",
      sourceEstimateId: estimate._id,
    },
  });
  return withStatus({ synced: true, skippedReason: null, quotation, ...approvalChange });
};

// Same as the estimate sync above, for quotations created from a custom quote. Without this,
// editing a custom quote after "Create Quotation" left the quotation on the old price/size.
exports.syncLinkedQuotationFromUpdatedCustomQuote = async ({ customQuote, user } = {}) => {
  const withStatus = (payload) => ({
    ...payload,
    approvalStatus: payload.quotation?.approval?.status || null,
    workflowStatus: getWorkflowStatus(payload.quotation),
  });
  if (!customQuote?._id) {
    return withStatus({ synced: false, skippedReason: "missing_custom_quote", quotation: null });
  }
  const quotation = await Quotation.findOne({ sourceCustomQuoteId: customQuote._id }).sort({
    createdAt: -1,
  });
  if (!quotation) {
    return withStatus({ synced: false, skippedReason: "not_converted", quotation: null });
  }
  if (!EDITABLE_QUOTATION_STATUSES.includes(quotation.status)) {
    return withStatus({ synced: false, skippedReason: "quotation_not_editable", quotation });
  }

  const prevPrice = quotation.finalPrice || quotation.basePrice;
  const payload = mapCustomQuoteToQuotationPayload(
    typeof customQuote.toObject === "function" ? customQuote.toObject() : customQuote,
    { _id: quotation.leadId, customerId: quotation.customerId },
    user
  );
  for (const [key, value] of Object.entries(payload)) {
    if (ESTIMATE_SYNC_SKIP_KEYS.has(key)) continue;
    if (["proposalDate", "validTill", "preparedBy"].includes(key)) continue;
    quotation[key] = value;
  }
  const approvalChange = applyVersionedApprovalOnQuotationEdit(quotation, user, {
    sourceLabel: "custom quote update",
  });
  await quotation.save();

  if ((quotation.finalPrice || quotation.basePrice) !== prevPrice) {
    await Lead.findByIdAndUpdate(quotation.leadId, {
      quoteValue: quotation.finalPrice || quotation.basePrice || 0,
    });
  }

  await auditService.log({
    type: "quotation",
    action: AUDIT_ACTIONS.QUOTATION_EDITED,
    leadId: quotation.leadId,
    customerId: quotation.customerId,
    performedBy: user._id,
    metadata: {
      quotationId: quotation._id,
      versionNumber: quotation.versionNumber,
      approvalStatus: quotation.approval?.status || "not_submitted",
      source: "custom_quote_update",
      sourceCustomQuoteId: customQuote._id,
    },
  });
  return withStatus({ synced: true, skippedReason: null, quotation, ...approvalChange });
};

const resolveLeadForEstimateConversion = async ({
  estimate,
  reqUser,
  explicitLeadId = null,
}) => {
  if (explicitLeadId) {
    const explicitAccess = await checkLeadAccess(explicitLeadId, reqUser);
    if (explicitAccess.error) {
      return { error: explicitAccess.error, code: explicitAccess.code || 400 };
    }
    return {
      lead: explicitAccess.lead,
      resolvedLeadId: explicitAccess.lead?._id || explicitLeadId,
      resolutionSource: "request_body_leadId",
    };
  }

  if (estimate.leadId) {
    const direct = await checkLeadAccess(estimate.leadId, reqUser);
    if (direct.error) return { error: direct.error, code: direct.code || 400 };
    return {
      lead: direct.lead,
      resolvedLeadId: direct.lead?._id || estimate.leadId,
      resolutionSource: "estimate_leadId",
    };
  }

  const jobNumber = String(estimate.jobNumber || "").trim();
  if (jobNumber) {
    const { resolveStoredJobId } = require('../../utils/leadProjectId')
    const leadByJobNumber = await Lead.findOne({ jobId: resolveStoredJobId(jobNumber) })
      .select("_id")
      .lean();
    if (leadByJobNumber?._id) {
      const byJob = await checkLeadAccess(leadByJobNumber._id, reqUser);
      if (byJob.error) return { error: byJob.error, code: byJob.code || 400 };
      return {
        lead: byJob.lead,
        resolvedLeadId: byJob.lead?._id || leadByJobNumber._id,
        resolutionSource: "estimate_jobNumber",
      };
    }
  }

  return {
    error:
      "Estimate is not linked to a lead. Provide body.leadId, or ensure estimate.jobNumber matches Lead.jobId.",
    code: 400,
  };
};

const resolveLeadForCustomQuoteConversion = async ({
  customQuote,
  reqUser,
  explicitLeadId = null,
}) => {
  if (explicitLeadId) {
    const explicitAccess = await checkLeadAccess(explicitLeadId, reqUser);
    if (explicitAccess.error) {
      return { error: explicitAccess.error, code: explicitAccess.code || 400 };
    }
    return {
      lead: explicitAccess.lead,
      resolvedLeadId: explicitAccess.lead?._id || explicitLeadId,
      resolutionSource: "request_body_leadId",
    };
  }

  if (customQuote.leadId) {
    const direct = await checkLeadAccess(customQuote.leadId, reqUser);
    if (direct.error) return { error: direct.error, code: direct.code || 400 };
    return {
      lead: direct.lead,
      resolvedLeadId: direct.lead?._id || customQuote.leadId,
      resolutionSource: "custom_quote_leadId",
    };
  }

  return {
    error:
      "Custom quote is not linked to a lead. Provide body.leadId before converting to a quotation.",
    code: 400,
  };
};

const findOrCreateQuotationFromCustomQuote = async ({
  customQuoteId,
  reqUser,
  forceNotSubmitted = false,
  explicitLeadId = null,
}) => {
  const customQuote = await CustomQuote.findOne(customQuoteAccessFilter(reqUser, customQuoteId));
  if (!customQuote) return { error: "Custom quote not found", code: 404 };

  const resolvedLead = await resolveLeadForCustomQuoteConversion({
    customQuote,
    reqUser,
    explicitLeadId,
  });
  if (resolvedLead.error) return { error: resolvedLead.error, code: resolvedLead.code };
  const lead = resolvedLead.lead;

  if (lead && String(customQuote.leadId || "") !== String(lead._id || "")) {
    customQuote.leadId = lead._id;
    await customQuote.save();
  }

  const existing = await Quotation.findOne({ sourceCustomQuoteId: customQuote._id })
    .sort({ createdAt: -1 })
    .lean();
  if (existing) {
    return {
      quotation: await Quotation.findById(existing._id),
      customQuote,
      lead,
      created: false,
    };
  }

  const quoteNumber = await generateQuoteNumber();
  const quotationPayload = mapCustomQuoteToQuotationPayload(
    customQuote.toObject(),
    lead,
    reqUser
  );

  if (forceNotSubmitted) {
    quotationPayload.approval = {
      status: "not_submitted",
      submittedBy: null,
      submittedAt: null,
      reviewedBy: null,
      reviewedAt: null,
      rejectionReason: "",
      approvedVersionNumber: null,
      history: [],
    };
  }

  const quotation = await Quotation.create({
    ...quotationPayload,
    quoteNumber,
  });

  await Lead.findByIdAndUpdate(lead._id, {
    isQuoteReady: true,
    quoteValue: quotation.basePrice || 0,
  });

  await auditService.log({
    type: "quotation",
    action: AUDIT_ACTIONS.QUOTATION_CREATED,
    leadId: lead._id,
    customerId: lead.customerId,
    performedBy: reqUser._id,
    metadata: {
      quotationId: quotation._id,
      quoteNumber: quotation.quoteNumber,
      source: "custom_quote_conversion",
      sourceCustomQuoteId: customQuote._id,
      approvalStatus: quotation.approval?.status || "not_submitted",
    },
  });

  if (!forceNotSubmitted && reqUser.role === "admin") {
    await auditService.log({
      type: "quotation",
      action: AUDIT_ACTIONS.QUOTATION_APPROVED,
      leadId: lead._id,
      customerId: lead.customerId,
      performedBy: reqUser._id,
      metadata: {
        quotationId: quotation._id,
        quoteNumber: quotation.quoteNumber,
        source: "custom_quote_conversion_admin",
      },
    });
  }

  return { quotation, customQuote, lead, created: true };
};

const findOrCreateQuotationFromEstimate = async ({
  estimateId,
  reqUser,
  forceNotSubmitted = false,
  explicitLeadId = null,
}) => {
  const estimate = await EstimateQuote.findById(estimateId);
  if (!estimate) {
    const customExists = await CustomQuote.findById(estimateId).select("_id").lean();
    if (customExists) {
      return {
        error:
          "This ID is a custom quote, not an estimate. Use POST /api/quotations/from-custom-quote/:customQuoteId",
        code: 400,
      };
    }
    return { error: "Estimate not found", code: 404 };
  }
  const resolvedLead = await resolveLeadForEstimateConversion({
    estimate,
    reqUser,
    explicitLeadId,
  });
  if (resolvedLead.error) return { error: resolvedLead.error, code: resolvedLead.code };
  const lead = resolvedLead.lead;

  if (lead && String(estimate.leadId || "") !== String(lead._id || "")) {
    estimate.leadId = lead._id;
    await estimate.save();
  }

  const existing = await Quotation.findOne({ sourceEstimateId: estimate._id })
    .sort({ createdAt: -1 })
    .lean();
  if (existing) return { quotation: await Quotation.findById(existing._id), estimate, lead, created: false };

  const quoteNumber = await generateQuoteNumber();
  const quotationPayload = mapEstimateToQuotationPayload(
    estimate.toObject(),
    lead,
    reqUser
  );

  if (forceNotSubmitted) {
    quotationPayload.approval = {
      status: "not_submitted",
      submittedBy: null,
      submittedAt: null,
      reviewedBy: null,
      reviewedAt: null,
      rejectionReason: "",
      approvedVersionNumber: null,
      history: [],
    };
  }

  const quotation = await Quotation.create({
    ...quotationPayload,
    quoteNumber,
  });

  await Lead.findByIdAndUpdate(lead._id, {
    isQuoteReady: true,
    quoteValue: quotation.basePrice || 0,
  });

  await auditService.log({
    type: "quotation",
    action: AUDIT_ACTIONS.QUOTATION_CREATED,
    leadId: lead._id,
    customerId: lead.customerId,
    performedBy: reqUser._id,
    metadata: {
      quotationId: quotation._id,
      quoteNumber: quotation.quoteNumber,
      source: "estimate_conversion",
      sourceEstimateId: estimate._id,
      approvalStatus: quotation.approval?.status || "not_submitted",
    },
  });

  if (!forceNotSubmitted && reqUser.role === "admin") {
    await auditService.log({
      type: "quotation",
      action: AUDIT_ACTIONS.QUOTATION_APPROVED,
      leadId: lead._id,
      customerId: lead.customerId,
      performedBy: reqUser._id,
      metadata: {
        quotationId: quotation._id,
        quoteNumber: quotation.quoteNumber,
        source: "estimate_conversion_admin",
      },
    });
  }

  return { quotation, estimate, lead, created: true };
};

exports.createQuotation = asyncHandler(async (req, res) => {
  const { leadId } = req.body;
  const { lead, error, code } = await checkLeadAccess(leadId, req.user);
  if (error) return code === 404 ? notFound(res, error) : forbidden(res, error);

  const { quoteNumber: _ignoredClientQuoteNumber, ...payload } = req.body;
  delete payload.customerId;
  payload.customerId = lead.customerId;
  if (payload.companyBrand !== undefined) {
    const brand = resolveCompanyKey(payload.companyBrand);
    if (payload.companyBrand !== null && payload.companyBrand !== "" && !brand) {
      return badRequest(res, "companyBrand must be SM (Storage Materials) or SBD (Steel Building Depot)");
    }
    payload.companyBrand = brand;
  }
  const quoteNumber = await generateQuoteNumber();
  const pricing = computeQuotePricing(payload);

  const quotation = await Quotation.create({
    ...payload,
    ...pricing,
    quoteNumber,
    createdBy: req.user._id,
    approval:
      req.user.role === "sales"
        ? {
            status: "not_submitted",
            history: [
              {
                status: "not_submitted",
                note: "Quotation created — click Send for Approval",
                by: req.user._id,
                at: new Date(),
                versionNumber: 1,
              },
            ],
          }
        : {
            status: "approved",
            reviewedBy: req.user._id,
            reviewedAt: new Date(),
            approvedVersionNumber: 1,
            history: [
              {
                status: "approved",
                note: "Admin-created quotation auto-approved",
                by: req.user._id,
                at: new Date(),
                versionNumber: 1,
              },
            ],
          },
  });

  // Sync lead — mark quote ready and update quoteValue
  const leadUpdate = { isQuoteReady: true };
  if (quotation.basePrice) leadUpdate.quoteValue = quotation.basePrice;
  await Lead.findByIdAndUpdate(leadId, leadUpdate);

  await auditService.log({
    type: "quotation",
    action: AUDIT_ACTIONS.QUOTATION_CREATED,
    leadId,
    customerId: lead.customerId,
    performedBy: req.user._id,
    metadata: {
      quotationId: quotation._id,
      basePrice: quotation.basePrice,
      approvalStatus: quotation.approval?.status || "not_submitted",
    },
  });
  if (req.user.role === "admin") {
    await auditService.log({
      type: "quotation",
      action: AUDIT_ACTIONS.QUOTATION_APPROVED,
      leadId,
      customerId: lead.customerId,
      performedBy: req.user._id,
      metadata: { quotationId: quotation._id, quoteNumber: quotation.quoteNumber, source: "create_quotation_admin" },
    });
  }

  const quotationObj = quotation.toObject();
  return created(res, {
    quotation: await decorateQuotationResponse(quotationObj, {
      includeEstimate: true,
      includeDocuments: true,
    }),
    requiresSubmitForApproval: req.user.role === "sales",
  });
});

exports.createQuotationFromEstimate = asyncHandler(async (req, res) => {
  const { estimateId } = req.params;
  const explicitLeadId = req.body?.leadId || null;
  const resolved = await findOrCreateQuotationFromEstimate({
    estimateId,
    reqUser: req.user,
    explicitLeadId,
  });
  if (resolved.error) {
    if (resolved.code === 404) return notFound(res, resolved.error);
    if (resolved.code === 403) return forbidden(res, resolved.error);
    return badRequest(res, resolved.error);
  }
  const { quotation, estimate } = resolved;

  const quotationObj = await decorateQuotationResponse(quotation.toObject(), {
    includeEstimate: true,
    includeDocuments: true,
  });
  return created(
    res,
    {
      quotation: quotationObj,
      sourceEstimate: {
        _id: estimate._id,
        status: estimate.status,
        leadId: estimate.leadId,
      },
      requiresSubmitForApproval:
        req.user.role === "sales" &&
        (quotation.approval?.status || "not_submitted") === "not_submitted",
    },
    "Quotation created from estimate"
  );
});

exports.createQuotationFromCustomQuote = asyncHandler(async (req, res) => {
  const { customQuoteId } = req.params;
  const explicitLeadId = req.body?.leadId || null;
  const resolved = await findOrCreateQuotationFromCustomQuote({
    customQuoteId,
    reqUser: req.user,
    explicitLeadId,
  });
  if (resolved.error) {
    if (resolved.code === 404) return notFound(res, resolved.error);
    if (resolved.code === 403) return forbidden(res, resolved.error);
    return badRequest(res, resolved.error);
  }
  const { quotation, customQuote } = resolved;

  const quotationObj = await decorateQuotationResponse(quotation.toObject(), {
    includeEstimate: true,
    includeDocuments: true,
  });
  return created(
    res,
    {
      quotation: quotationObj,
      sourceCustomQuote: {
        _id: customQuote._id,
        status: customQuote.status,
        leadId: customQuote.leadId,
        sell: customQuote.sell,
      },
      requiresSubmitForApproval:
        req.user.role === "sales" &&
        (quotation.approval?.status || "not_submitted") === "not_submitted",
    },
    "Quotation created from custom quote"
  );
});

exports.getQuotation = asyncHandler(async (req, res) => {
  const quotation = await populateQuotationUsers(Quotation.findById(req.params.quotationId)).lean();
  if (!quotation) return notFound(res, "Quotation not found");
  const { error: accessError, code } = await checkLeadAccess(quotation.leadId, req.user);
  if (accessError) return code === 404 ? notFound(res, accessError) : forbidden(res, accessError);

  const includeEstimate = toBoolean(req.query.includeEstimate, true);
  const includeDocuments = toBoolean(req.query.includeDocuments, true);
  return success(res, {
    quotation: await decorateQuotationResponse(quotation, {
      includeEstimate,
      includeDocuments,
    }),
  });
});

exports.downloadQuotationPdf = asyncHandler(async (req, res) => {
  const quotation = await Quotation.findById(req.params.quotationId);
  if (!quotation) return notFound(res, "Quotation not found");

  const { error: accessError, code } = await checkLeadAccess(quotation.leadId, req.user);
  if (accessError) return code === 404 ? notFound(res, accessError) : forbidden(res, accessError);

  const customer = await Customer.findById(quotation.customerId).lean();
  const sourceEstimate = quotation.sourceEstimateId
    ? await EstimateQuote.findById(quotation.sourceEstimateId).lean()
    : null;
  const sections = parsePdfSections(req.query.sections);
  const format = String(req.query.format || "pdf").trim().toLowerCase();

  try {
    let pdfPayload = mapQuotationToDocumentPayload(quotation.toObject(), customer || {}, sourceEstimate);
    if (!sourceEstimate && !quotation.companyBrand && quotation.sourceCustomQuoteId) {
      const cq = await CustomQuote.findById(quotation.sourceCustomQuoteId).lean();
      if (cq?.company) {
        pdfPayload.companyBrand = cq.company;
        pdfPayload.company = cq.company;
      }
    }
    if (format === "html") {
      const assembledHtml = generateAssembledHtml({
        ...pdfPayload,
        sections,
      });
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.send(assembledHtml);
    }

    const pdfBuffer = await generateAssembledQuotePdf({ ...pdfPayload, sections });
    const fileName = `Quotation-${quotation.quoteNumber || quotation._id}.pdf`.replace(/[^\w.-]+/g, "_");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${fileName}"`);
    return res.send(pdfBuffer);
  } catch (err) {
    return badRequest(res, `PDF generation failed: ${err.message}`);
  }
});

// PATCH /api/quotations/:quotationId/brand — switch the letterhead (SM ↔ SBD).
// Price and scope don't change, so this does not reset approval and works after approval
// or sending. Only an accepted quotation is locked (the customer signed that document).
exports.updateQuotationBrand = asyncHandler(async (req, res) => {
  const quotation = await Quotation.findById(req.params.quotationId);
  if (!quotation) return notFound(res, "Quotation not found");
  const { error: accessError, code } = await checkLeadAccess(quotation.leadId, req.user);
  if (accessError) return code === 404 ? notFound(res, accessError) : forbidden(res, accessError);

  const brand = resolveCompanyKey(req.body.companyBrand);
  if (!brand) return badRequest(res, "companyBrand must be SM (Storage Materials) or SBD (Steel Building Depot)");
  if (quotation.status === "accepted") {
    return badRequest(res, "This quotation was accepted by the customer; its company can no longer be changed");
  }

  const previous = quotation.companyBrand || null;
  quotation.companyBrand = brand;
  await quotation.save();

  // Keep the source estimate / custom quote on the same brand so re-syncs don't flip it back.
  if (quotation.sourceEstimateId) {
    await EstimateQuote.updateOne({ _id: quotation.sourceEstimateId }, { $set: { companyBrand: brand } });
  }
  if (quotation.sourceCustomQuoteId) {
    await CustomQuote.updateOne({ _id: quotation.sourceCustomQuoteId }, { $set: { company: brand } });
  }

  await auditService.log({
    type: "quotation",
    action: AUDIT_ACTIONS.QUOTATION_EDITED,
    leadId: quotation.leadId,
    customerId: quotation.customerId,
    performedBy: req.user._id,
    metadata: { quotationId: quotation._id, field: "companyBrand", from: previous, to: brand },
  });

  return success(
    res,
    { quotationId: quotation._id, quoteNumber: quotation.quoteNumber, companyBrand: brand, company: getCompanyInfo(brand).name },
    "Quotation company updated"
  );
});

exports.updateQuotation = asyncHandler(async (req, res) => {
  const quotation = await Quotation.findById(req.params.quotationId);
  if (!quotation) return notFound(res, "Quotation not found");
  if (!EDITABLE_QUOTATION_STATUSES.includes(quotation.status)) {
    return badRequest(res, "Only draft or sent quotations can be edited");
  }
  const { error: accessError, code } = await checkLeadAccess(quotation.leadId, req.user);
  if (accessError) return code === 404 ? notFound(res, accessError) : forbidden(res, accessError);

  // Per spec line 614: same fields as POST except quoteNumber (never editable)
  const ALLOWED = [
    "companyBrand",
    "buildingType",
    "basePrice",
    "maxPrice",
    "sqft",
    "width",
    "length",
    "height",
    "currency",
    "roofStyle",
    "validTill",
    "location",
    "windLoad",
    "snowLoad",
    "paymentTerms",
    "companyName",
    "estimatedDelivery",
    "includedMaterials",
    "optionalAddOns",
    "specialNote",
    "internalNotes",
    "priorityLevel",
    "proposalDate",
    "validity",
    "preparedBy",
    "assignedSalesperson",
    "margin",
    "leftEaveHeight",
    "rightEaveHeight",
    "roofSlope",
    "frameType",
    "endwallType",
    "girtType",
    "purlinType",
    "bracingType",
    "roofPanel",
    "wallPanelType",
    "roofColor",
    "wallColor",
    "trimColor",
    "baseAngle",
    "insulation",
    "shippingCost",
    "deliveryType",
    "shippingIncluded",
    "materialCost",
    "freightCost",
    "markupPercent",
    "doors",
    "includedComponents",
    "exclusions",
    "clientNotes",
    "changeNote",
  ];
  const prevBasePrice = quotation.basePrice;
  if (req.body.companyBrand !== undefined && req.body.companyBrand !== null) {
    const brand = resolveCompanyKey(req.body.companyBrand);
    if (!brand) return badRequest(res, "companyBrand must be SM (Storage Materials) or SBD (Steel Building Depot)");
    req.body.companyBrand = brand;
  }
  ALLOWED.forEach((k) => {
    if (req.body[k] !== undefined) quotation[k] = req.body[k];
  });

  // Per spec line 616: re-run auto-calculations if any pricing input changed
  const RECALC_KEYS = [
    "width",
    "length",
    "materialCost",
    "freightCost",
    "markupPercent",
  ];
  if (RECALC_KEYS.some((k) => req.body[k] !== undefined)) {
    const pricing = computeQuotePricing(quotation);
    Object.assign(quotation, pricing);
  }

  // Per spec line 615: auto-increment versionNumber on every save
  const approvalChange = applyVersionedApprovalOnQuotationEdit(quotation, req.user, {
    sourceLabel: "quotation edit",
  });

  await quotation.save();

  // Keep lead.quoteValue in sync when basePrice changes
  if (
    req.body.basePrice !== undefined &&
    req.body.basePrice !== prevBasePrice
  ) {
    await Lead.findByIdAndUpdate(quotation.leadId, {
      quoteValue: req.body.basePrice,
    });
  }

  await auditService.log({
    type: "quotation",
    action: AUDIT_ACTIONS.QUOTATION_EDITED,
    leadId: quotation.leadId,
    customerId: quotation.customerId,
    performedBy: req.user._id,
    metadata: {
      quotationId: quotation._id,
      versionNumber: quotation.versionNumber,
      approvalStatus: quotation.approval?.status || "not_submitted",
      reopenedFromSent: approvalChange.reopenedFromSent,
    },
  });
  return success(res, {
    quotation: await decorateQuotationResponse(quotation.toObject(), {
      includeEstimate: true,
      includeDocuments: true,
    }),
    requiresSubmitForApproval: Boolean(approvalChange.requiresSubmitForApproval),
  });
});

exports.sendQuotation = asyncHandler(async (req, res) => {
  if (!mailer.isEmailConfigured()) {
    return badRequest(res, "Email service is not configured. Set SENDGRID_API_KEY.");
  }
  const quotation = await Quotation.findById(req.params.quotationId);
  if (!quotation) return notFound(res, "Quotation not found");
  const { error: accessError, code } = await checkLeadAccess(quotation.leadId, req.user);
  if (accessError) return code === 404 ? notFound(res, accessError) : forbidden(res, accessError);
  const readyError = assertQuotationReadyToSend(quotation);
  if (readyError) return badRequest(res, readyError);

  const customer = await Customer.findById(quotation.customerId);
  if (!customer) return notFound(res, "Customer not found");
  const recipients = resolveOutboundRecipients({
    body: req.body,
    fallbackToEmail: customer.email,
  });
  if (recipients.error) return badRequest(res, recipients.error);
  const customMessage = recipients.customMessage;
  const messageSourceKey = recipients.messageSourceKey;
  const requestedSections =
    Array.isArray(req.body?.sections) && req.body.sections.length
      ? req.body.sections
      : ["quote", "sow", "contract", "drawings"];

  const runningJob = await findActiveEmailSendJob({
    type: "quotation",
    resourceId: quotation._id,
  });

  if (!runningJob) {
    applyQuotationSentFields(quotation, {
      sendMethod: "platform",
      sentTo: recipients.toEmail,
      sentCc: recipients.cc,
      sentMessage: customMessage,
    });
    pushApprovalHistory(quotation, {
      status: "sent",
      note: `Quotation sent to ${recipients.toEmail}${recipients.cc.length ? ` (cc: ${recipients.cc.join(", ")})` : ""}`,
      by: req.user._id,
    });
    await quotation.save();
    await finalizeLinkedEstimateIfDraft(quotation.toObject ? quotation.toObject() : quotation);
    await advanceLeadToProposalSent(quotation.leadId, req.user._id);

    await queueEmailSendJob({
      type: "quotation",
      resourceId: quotation._id,
      leadId: quotation.leadId,
      customerId: quotation.customerId,
      triggeredBy: req.user._id,
      payload: {
        toEmail: recipients.toEmail,
        cc: recipients.cc,
        customMessage,
        messageSourceKey,
        requestedSections,
      },
    });
  }

  return success(
    res,
    {
      quotation: await decorateQuotationResponse(quotation.toObject(), {
        includeEstimate: true,
        includeDocuments: true,
      }),
      emailProvider: "sendgrid",
      sendMethod: "platform",
      sentTo: recipients.toEmail,
      sentCc: recipients.cc,
      messageIncluded: Boolean(customMessage),
      messageSourceKey,
      draftHtmlIncluded: true,
      pdfAttached: true,
      pdfWarning: null,
    },
    "Quotation sent successfully",
  );
});

exports.markQuotationSent = asyncHandler(async (req, res) => {
  const quotation = await Quotation.findById(req.params.quotationId);
  if (!quotation) return notFound(res, "Quotation not found");
  const { error: accessError, code } = await checkLeadAccess(quotation.leadId, req.user);
  if (accessError) return code === 404 ? notFound(res, accessError) : forbidden(res, accessError);
  if (quotation.status === "sent") {
    return badRequest(res, "Quotation is already marked as sent");
  }
  const readyError = assertQuotationReadyToSend(quotation);
  if (readyError) return badRequest(res, readyError);

  const sentAt = req.body?.sentAt ? new Date(req.body.sentAt) : new Date();
  if (Number.isNaN(sentAt.getTime())) return badRequest(res, "Invalid sentAt");
  const note = String(req.body?.note || req.body?.message || "").trim();

  applyQuotationSentFields(quotation, {
    sendMethod: "manual",
    sentTo: "",
    sentCc: [],
    sentMessage: note,
    sentAt,
  });
  pushApprovalHistory(quotation, {
    status: "sent",
    note: note || "Marked as sent (sent outside the platform)",
    by: req.user._id,
    at: sentAt,
  });
  await quotation.save();
  await finalizeLinkedEstimateIfDraft(quotation.toObject ? quotation.toObject() : quotation);
  await advanceLeadToProposalSent(quotation.leadId, req.user._id);

  await auditService.log({
    type: "quotation",
    action: AUDIT_ACTIONS.QUOTATION_SENT,
    leadId: quotation.leadId,
    customerId: quotation.customerId,
    performedBy: req.user._id,
    metadata: {
      quotationId: quotation._id,
      sendMethod: "manual",
      sentAt,
      note: note || null,
    },
  });

  quoteSummaryService
    .generateAndSave(quotation, quotation.leadId, quotation.customerId)
    .catch((err) => console.error("[QuoteSummary]", err.message));

  return success(
    res,
    {
      quotation: await decorateQuotationResponse(quotation.toObject(), {
        includeEstimate: true,
        includeDocuments: true,
      }),
      sendMethod: "manual",
    },
    "Quotation marked as sent",
  );
});

exports.submitQuotationForApproval = asyncHandler(async (req, res) => {
  const routeId = req.params.quotationId;
  const bodyEstimateId = req.body?.estimateId;
  const explicitLeadId = req.body?.leadId || null;
  let quotation = await Quotation.findById(routeId);

  if (!quotation && bodyEstimateId) {
    const resolved = await findOrCreateQuotationFromEstimate({
      estimateId: bodyEstimateId,
      reqUser: req.user,
      forceNotSubmitted: true,
      explicitLeadId,
    });
    if (resolved.error) {
      if (resolved.code === 404) return notFound(res, resolved.error);
      if (resolved.code === 403) return forbidden(res, resolved.error);
      return badRequest(res, resolved.error);
    }
    quotation = resolved.quotation;
  }

  if (!quotation) {
    const resolved = await findOrCreateQuotationFromEstimate({
      estimateId: routeId,
      reqUser: req.user,
      forceNotSubmitted: true,
      explicitLeadId,
    });
    if (!resolved.error) {
      quotation = resolved.quotation;
    }
  }

  if (!quotation) return notFound(res, "Quotation not found");
  if (quotation.status === "sent") return badRequest(res, "Sent quotation cannot be submitted for approval");
  const { error: accessError, code } = await checkLeadAccess(quotation.leadId, req.user);
  if (accessError) return code === 404 ? notFound(res, accessError) : forbidden(res, accessError);

  ensureApprovalState(quotation);
  if (quotation.approval.status === "pending_approval") {
    return success(
      res,
      {
        quotation: await decorateQuotationResponse(quotation.toObject(), {
          includeEstimate: true,
          includeDocuments: true,
        }),
      },
      "Quotation already pending approval"
    );
  }
  quotation.approval.status = "pending_approval";
  quotation.approval.submittedBy = req.user._id;
  quotation.approval.submittedAt = new Date();
  quotation.approval.reviewedBy = null;
  quotation.approval.reviewedAt = null;
  quotation.approval.rejectionReason = "";
  quotation.approval.approvedVersionNumber = null;
  pushApprovalHistory(quotation, {
    status: "pending_approval",
    note: req.body?.note || "Submitted for admin approval",
    by: req.user._id,
  });
  await quotation.save();

  await auditService.log({
    type: "quotation",
    action: AUDIT_ACTIONS.QUOTATION_SUBMITTED_FOR_APPROVAL,
    leadId: quotation.leadId,
    customerId: quotation.customerId,
    performedBy: req.user._id,
    metadata: { quotationId: quotation._id, quoteNumber: quotation.quoteNumber, versionNumber: quotation.versionNumber },
  });

  await notifyAdminsApprovalRequest({
    title: "Quotation pending approval",
    entityLabel: "Quotation",
    entityRef: quotation.quoteNumber || "",
    leadId: quotation.leadId,
    refId: quotation._id,
    refModel: "Quotation",
    type: "quotation",
    note: req.body?.note ? String(req.body.note).trim() : "",
  });

  return success(
    res,
    {
      quotation: await decorateQuotationResponse(quotation.toObject(), {
        includeEstimate: true,
        includeDocuments: true,
      }),
    },
    "Quotation submitted for approval"
  );
});

exports.approveQuotation = asyncHandler(async (req, res) => {
  if (req.user.role !== "admin") return forbidden(res, "Only admin can approve quotations");
  const quotation = await Quotation.findById(req.params.quotationId);
  if (!quotation) return notFound(res, "Quotation not found");
  ensureApprovalState(quotation);
  if (quotation.approval.status !== "pending_approval") {
    return badRequest(res, "Only pending approval quotations can be approved");
  }
  quotation.approval.status = "approved";
  quotation.approval.reviewedBy = req.user._id;
  quotation.approval.reviewedAt = new Date();
  quotation.approval.rejectionReason = "";
  quotation.approval.approvedVersionNumber = Number(quotation.versionNumber || 1);
  pushApprovalHistory(quotation, {
    status: "approved",
    note: req.body?.note || "Approved by admin",
    by: req.user._id,
  });
  await quotation.save();
  await finalizeLinkedEstimateIfDraft(quotation.toObject ? quotation.toObject() : quotation);

  await auditService.log({
    type: "quotation",
    action: AUDIT_ACTIONS.QUOTATION_APPROVED,
    leadId: quotation.leadId,
    customerId: quotation.customerId,
    performedBy: req.user._id,
    metadata: { quotationId: quotation._id, quoteNumber: quotation.quoteNumber, approvedVersionNumber: quotation.approval.approvedVersionNumber },
  });

  await notifySubmitterOutcome({
    userId: quotation.approval.submittedBy,
    leadId: quotation.leadId,
    title: "Quotation approved",
    body: `Quotation ${quotation.quoteNumber} was approved. You can send it to the customer.`,
    type: "quotation",
    priority: "medium",
    refId: quotation._id,
    refModel: "Quotation",
  });

  return success(
    res,
    {
      quotation: await decorateQuotationResponse(quotation.toObject(), {
        includeEstimate: true,
        includeDocuments: true,
      }),
    },
    "Quotation approved"
  );
});

exports.rejectQuotationApproval = asyncHandler(async (req, res) => {
  if (req.user.role !== "admin") return forbidden(res, "Only admin can reject quotations");
  const quotation = await Quotation.findById(req.params.quotationId);
  if (!quotation) return notFound(res, "Quotation not found");
  ensureApprovalState(quotation);
  if (quotation.approval.status !== "pending_approval") {
    return badRequest(res, "Only pending approval quotations can be rejected");
  }
  const reason = String(req.body?.reason || req.body?.note || "").trim();
  if (!reason) return badRequest(res, "Rejection reason is required");

  quotation.approval.status = "rejected";
  quotation.approval.reviewedBy = req.user._id;
  quotation.approval.reviewedAt = new Date();
  quotation.approval.rejectionReason = reason;
  quotation.approval.approvedVersionNumber = null;
  pushApprovalHistory(quotation, {
    status: "rejected",
    note: reason,
    by: req.user._id,
  });
  await quotation.save();

  await auditService.log({
    type: "quotation",
    action: AUDIT_ACTIONS.QUOTATION_APPROVAL_REJECTED,
    leadId: quotation.leadId,
    customerId: quotation.customerId,
    performedBy: req.user._id,
    metadata: { quotationId: quotation._id, quoteNumber: quotation.quoteNumber, reason },
  });

  await notifySubmitterOutcome({
    userId: quotation.approval.submittedBy,
    leadId: quotation.leadId,
    title: "Quotation rejected",
    body: `Quotation ${quotation.quoteNumber} was rejected: ${reason}`,
    type: "quotation",
    priority: "high",
    refId: quotation._id,
    refModel: "Quotation",
  });

  return success(
    res,
    {
      quotation: await decorateQuotationResponse(quotation.toObject(), {
        includeEstimate: true,
        includeDocuments: true,
      }),
    },
    "Quotation rejected"
  );
});

exports.getQuotationStats = asyncHandler(async (req, res) => {
  const dateFilter = buildDateFilter(req.query);
  const filter = { ...dateFilter };
  if (req.user.role === "sales") filter.createdBy = req.user._id;

  const quotations = await Quotation.find(filter).select("status approval").lean();
  const stats = {
    total: quotations.length,
    approved: 0,
    accepted: 0,
    pendingApproval: 0,
    adminRejected: 0,
    clientRejected: 0,
    rejected: 0, // adminRejected + clientRejected (legacy total)
    sent: 0,
    draft: 0,
  };

  for (const quotation of quotations) {
    const workflowStatus = getWorkflowStatus(quotation);
    if (workflowStatus === "accepted") stats.accepted += 1;
    else if (workflowStatus === "approved") stats.approved += 1;
    else if (workflowStatus === "pending_approval") stats.pendingApproval += 1;
    else if (workflowStatus === "admin_rejected") {
      stats.adminRejected += 1;
      stats.rejected += 1;
    } else if (workflowStatus === "client_rejected") {
      stats.clientRejected += 1;
      stats.rejected += 1;
    } else if (workflowStatus === "sent") stats.sent += 1;
    else stats.draft += 1;
  }

  return success(res, {
    ...stats,
    pending_approval: stats.pendingApproval,
    statusLabels: QUOTATION_STATUS_LABELS,
  });
});

exports.getPendingQuotationApprovals = asyncHandler(async (req, res) => {
  if (req.user.role !== "admin") return forbidden(res, "Only admin can view pending quotation approvals");
  const {
    leadId,
    status,
    approvalStatus,
    search,
    buildingType,
    startDate,
    endDate,
    page = 1,
    limit = 20,
    sort = "latest",
  } = req.query;
  const dateFilter = buildDateFilter({ startDate, endDate });
  const parsedPage = Math.max(parseInt(page, 10) || 1, 1);
  const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 200);
  const skip = (parsedPage - 1) * parsedLimit;

  const filter = { ...dateFilter };
  if (leadId) filter.leadId = leadId;
  if (buildingType) filter.buildingType = buildingType;
  if (search) filter.quoteNumber = { $regex: String(search).trim(), $options: "i" };

  const normalizedApprovalStatus = String(approvalStatus || "").trim().toLowerCase();
  if (normalizedApprovalStatus && !QUOTATION_APPROVAL_STATUSES.includes(normalizedApprovalStatus)) {
    return badRequest(
      res,
      `Invalid approvalStatus. Use: ${QUOTATION_APPROVAL_STATUSES.join(", ")}`
    );
  }
  if (normalizedApprovalStatus) {
    filter["approval.status"] = normalizedApprovalStatus;
  }

  const normalizedStatus = String(status || "").trim().toLowerCase();
  if (normalizedStatus) {
    if (!QUOTATION_STATUS_FILTERS.includes(normalizedStatus)) {
      return badRequest(
        res,
        `Invalid status. Use: ${QUOTATION_STATUS_FILTERS.join(", ")}`
      );
    }
    if (normalizedStatus === "pending_approval") filter["approval.status"] = "pending_approval";
    else if (normalizedStatus === "pending") filter["approval.status"] = "pending_approval";
    else if (normalizedStatus === "approved") filter["approval.status"] = "approved";
    else if (normalizedStatus === "rejected") filter["approval.status"] = "rejected";
    else if (normalizedStatus === "draft") filter["approval.status"] = "not_submitted";
    else if (["sent", "accepted"].includes(normalizedStatus)) filter.status = normalizedStatus;
  }

  // Admin inbox default: only quotations waiting for approval (unless filters passed).
  if (!normalizedApprovalStatus && !normalizedStatus) {
    filter["approval.status"] = "pending_approval";
  }

  const normalizedSort = String(sort || "latest").trim().toLowerCase();
  if (!QUOTATION_SORT_VALUES.includes(normalizedSort)) {
    return badRequest(
      res,
      `Invalid sort. Use: ${QUOTATION_SORT_VALUES.join(", ")}`
    );
  }
  const sortQuery = normalizedSort === "oldest" ? { createdAt: 1 } : { createdAt: -1 };

  const [quotations, total] = await Promise.all([
    Quotation.find(filter)
      .populate("customerId", "firstName lastName email company")
      .populate("leadId", "jobId projectName")
      .populate("createdBy", QUOTATION_USER_FIELDS)
      .populate("approval.submittedBy", QUOTATION_USER_FIELDS)
      .populate("approval.reviewedBy", QUOTATION_USER_FIELDS)
      .populate("approval.history.by", QUOTATION_USER_FIELDS)
      .sort(sortQuery)
      .skip(skip)
      .limit(parsedLimit)
      .lean(),
    Quotation.countDocuments(filter),
  ]);

  const decorated = quotations.map((q) =>
    applyApprovalDecorators({
      ...q,
      pdfLink: buildQuotationPdfLink(q),
    })
  );
  await attachCustomerEmails(decorated);

  return success(res, {
    quotations: decorated,
    pagination: {
      page: parsedPage,
      limit: parsedLimit,
      total,
    },
    filters: {
      leadId: leadId || null,
      status: normalizedStatus || null,
      approvalStatus: normalizedApprovalStatus || null,
      buildingType: buildingType || null,
      search: search || null,
      startDate: startDate || null,
      endDate: endDate || null,
      sort: normalizedSort,
    },
  });
});

exports.getQuoteSummary = asyncHandler(async (req, res) => {
  const summary = await QuoteSummary.findOne({
    quotationId: req.params.quotationId,
  }).lean();
  if (!summary) return notFound(res, "Summary not generated yet");
  return success(res, { summary });
});

exports.deleteQuotation = asyncHandler(async (req, res) => {
  const quotation = await Quotation.findById(req.params.quotationId)
  if (!quotation) return notFound(res, 'Quotation not found')
  if (req.user.role === 'sales' && String(quotation.createdBy) !== String(req.user._id)) {
    return forbidden(res, 'Access denied')
  }
  if (quotation.status !== 'draft') return badRequest(res, 'Only draft quotations can be deleted')

  await Quotation.findByIdAndDelete(req.params.quotationId)

  await auditService.log({
    type: 'quotation',
    action: AUDIT_ACTIONS.QUOTATION_DELETED,
    leadId: quotation.leadId,
    customerId: quotation.customerId,
    performedBy: req.user._id,
    metadata: { quotationId: quotation._id },
  })

  return success(res, {}, 'Quotation deleted')
})

const pickQuoteSalesTax = (source = {}) => {
  const candidates = [
    source.salesTax,
    source.fullQuoteResult?.salesTax,
    source.storagePricingResult?.salesTax,
  ].filter((st) => st && typeof st === "object");
  // Top-level salesTax often exists with amount 0 after edits; prefer nested quote tax when populated.
  const salesTax =
    candidates.find((st) => toNumber(st.amount, 0) > 0) ||
    candidates[0] ||
    {};
  return {
    tax: toNumber(salesTax.amount, 0),
    taxRate: toNumber(salesTax.rate, 0),
    taxableBase: toNumber(salesTax.taxableBase, 0),
    taxNote: String(salesTax.note || "").trim(),
  };
};

const roundMoney = (value) => Math.max(0, Math.round(toNumber(value, 0) * 100) / 100);

const addonIncludedAmount = (addon = {}, field) =>
  addon?.include ? toNumber(addon[field], 0) : 0;

const resolveQuoteAmountWithoutMarkup = (quotation = {}, estimate = null) => {
  if (estimate) {
    const sp = estimate.storagePricingResult;
    if (estimate.jobType === "Storage" && sp) {
      const passThrough = toNumber(sp.shipping, 0) + toNumber(sp.drawings, 0);
      const cogs = toNumber(sp.totalCogs, 0);
      if (cogs > 0 || passThrough > 0) return cogs + passThrough;
    }

    const pricing = estimate.fullQuoteResult?.pricing || estimate.pricingResult || {};
    const concrete = estimate.fullQuoteResult?.concrete || estimate.concreteAddon || {};
    const insulation = estimate.fullQuoteResult?.insulation || estimate.insulationAddon || {};
    const buildingCost = toNumber(pricing.totCost, toNumber(estimate.totalCOGS, 0));
    const cogs =
      buildingCost +
      addonIncludedAmount(concrete, "cost") +
      addonIncludedAmount(insulation, "cost");
    if (cogs > 0) return cogs;
  }

  return toNumber(quotation.totalCOGS, 0);
};

const buildQuoteInvoiceBreakdown = (quotation = {}, estimate = null) => {
  const picked = pickQuoteSalesTax(estimate || {});
  const tax = roundMoney(picked.tax);
  const estimateGrand = estimate
    ? roundMoney(resolveEstimateGrandTotal(estimate))
    : 0;
  const quoteStoredTotal = roundMoney(
    toNumber(quotation.finalPrice, 0) || toNumber(quotation.basePrice, 0),
  );
  // Invoice + milestones must use the same contract grand as the approved estimate / quote PDF.
  // quotation.finalPrice can lag after COG edits (shows COGS+small markup only).
  const total = estimateGrand || quoteStoredTotal;
  const subtotal = roundMoney(Math.max(0, total - tax));

  let amountWithoutMarkup = roundMoney(resolveQuoteAmountWithoutMarkup(quotation, estimate));
  if (amountWithoutMarkup <= 0 || amountWithoutMarkup > subtotal) {
    amountWithoutMarkup = subtotal;
  }
  const markup = roundMoney(subtotal - amountWithoutMarkup);

  return {
    amountWithoutMarkup,
    subtotalWithoutMarkup: amountWithoutMarkup,
    markup,
    subtotal,
    subtotalWithMarkup: subtotal,
    tax,
    total,
    taxRate: picked.taxRate,
    taxableBase: picked.taxableBase,
    taxNote: picked.taxNote,
    estimateGrand,
    quoteStoredTotal,
    quotationTotalStale:
      estimateGrand > 0 &&
      quoteStoredTotal > 0 &&
      Math.abs(estimateGrand - quoteStoredTotal) > 0.01,
  };
};

exports.getLatestApprovedQuotationTax = asyncHandler(async (req, res) => {
  const { leadId } = req.params;
  const { lead, error: accessError, code } = await checkLeadAccess(leadId, req.user);
  if (accessError) return code === 404 ? notFound(res, accessError) : forbidden(res, accessError);

  const quotation = await Quotation.findOne({
    leadId,
    "approval.status": "approved",
  })
    .sort({ "approval.reviewedAt": -1, createdAt: -1 })
    .lean();

  if (!quotation) {
    return notFound(res, "No approved quotation found for this lead");
  }

  const { findEstimateForLeadPayment } = require("../../services/paymentScheduleFromEstimate.service");
  const estimate = await findEstimateForLeadPayment(leadId, quotation);

  const breakdown = buildQuoteInvoiceBreakdown(quotation, estimate);

  // Prefill Payment Schedule on invoice form the same way tax is prefilled.
  const {
    ensurePaymentScheduleFromEstimate,
    suggestPaymentStagesFromEstimate,
  } = require("../../services/paymentScheduleFromEstimate.service");
  const PaymentSchedule = require("../../models/PaymentSchedule");

  let paymentSchedule = await PaymentSchedule.findOne({ leadId }).lean();
  let paymentScheduleSeededFromQuote = false;
  if (!paymentSchedule?.stages?.length && lead) {
    const seeded = await ensurePaymentScheduleFromEstimate({
      lead,
      userId: req.user._id,
      quotationId: quotation._id,
    });
    if (seeded.schedule) {
      paymentSchedule =
        typeof seeded.schedule.toObject === "function"
          ? seeded.schedule.toObject()
          : seeded.schedule;
      paymentScheduleSeededFromQuote = Boolean(seeded.seeded);
    }
  }
  const quoteMilestoneSuggested = await suggestPaymentStagesFromEstimate(
    leadId,
    quotation._id,
  );
  const suggested = paymentSchedule?.stages?.length
    ? {
        stages: paymentSchedule.stages,
        totalAmount: paymentSchedule.totalAmount,
        quotationId: quotation._id,
      }
    : quoteMilestoneSuggested;
  const paymentScheduleOutOfSync =
    Boolean(paymentSchedule?.stages?.length) &&
    Boolean(quoteMilestoneSuggested?.stages?.length) &&
    Math.abs(
      Number(paymentSchedule.totalAmount || 0) -
        Number(quoteMilestoneSuggested.totalAmount || 0),
    ) > 0.01;

  const invoiceTotal = breakdown.total;
  const scheduleTotal = Number(suggested.totalAmount || 0);
  const paymentScheduleExceedsInvoiceTotal =
    scheduleTotal > 0 &&
    invoiceTotal > 0 &&
    scheduleTotal - invoiceTotal > 0.01;

  const quoteLabel = quotation.quoteNumber || "Project Quote";
  const invoicePrefill = {
    description: `Project Quote — ${quoteLabel}`,
    subtotal: breakdown.amountWithoutMarkup,
    markupTotal: breakdown.markup,
    tax: breakdown.tax,
    discount: 0,
    totalAmount: breakdown.total,
    lineItems: [
      {
        description: `Project Quote — ${quoteLabel}`,
        rate: breakdown.amountWithoutMarkup,
        quantity: 1,
        markup: breakdown.markup,
        markupType: "amount",
        tax: 0,
        taxType: "amount",
        total: breakdown.amountWithoutMarkup,
      },
    ],
  };

  return success(res, {
    leadId: quotation.leadId,
    quotationId: quotation._id,
    quoteNumber: quotation.quoteNumber || "",
    amountWithoutMarkup: breakdown.amountWithoutMarkup,
    subtotalWithoutMarkup: breakdown.subtotalWithoutMarkup,
    markup: breakdown.markup,
    subtotal: breakdown.subtotal,
    subtotalWithMarkup: breakdown.subtotalWithMarkup,
    tax: breakdown.tax,
    total: breakdown.total,
    invoicePrefill,
    taxRate: breakdown.taxRate,
    taxableBase: breakdown.taxableBase,
    taxNote:
      breakdown.taxNote ||
      (breakdown.tax > 0
        ? "Tax is 7% of materials and insulation only. Labor is not taxed."
        : ""),
    currency: quotation.currency || "USD",
    approvalStatus: quotation.approval?.status || "approved",
    versionNumber: quotation.versionNumber || 1,
    reviewedAt: quotation.approval?.reviewedAt || null,
    paymentSchedule: paymentSchedule || null,
    paymentScheduleStages: suggested.stages || [],
    paymentScheduleTotal: suggested.totalAmount || 0,
    paymentScheduleSeededFromQuote,
    paymentScheduleOutOfSync,
    paymentScheduleExceedsInvoiceTotal,
    quoteMilestoneStages: quoteMilestoneSuggested.stages || [],
    quoteMilestoneTotal: quoteMilestoneSuggested.totalAmount || 0,
    quotationTotalStale: breakdown.quotationTotalStale || false,
    estimateGrandTotal: breakdown.estimateGrand || breakdown.total,
    quoteStoredTotal: breakdown.quoteStoredTotal || 0,
  });
});

exports.getLeadQuotations = asyncHandler(async (req, res) => {
  const { leadId } = req.params;
  const dateFilter = buildDateFilter(req.query);

  const quotations = await Quotation.find({ leadId, ...dateFilter })
    .populate("createdBy", QUOTATION_USER_FIELDS)
    .populate("approval.submittedBy", QUOTATION_USER_FIELDS)
    .populate("approval.reviewedBy", QUOTATION_USER_FIELDS)
    .populate("approval.history.by", QUOTATION_USER_FIELDS)
    .sort({ createdAt: -1 })
    .lean();

  const { status, approvalStatus } = req.query;
  let rows = quotations;
  if (status) rows = rows.filter((q) => q.status === status);
  if (approvalStatus && QUOTATION_APPROVAL_STATUSES.includes(approvalStatus)) {
    rows = rows.filter((q) => (q.approval?.status || "not_submitted") === approvalStatus);
  }

  const decorated = rows.map((q) =>
    applyApprovalDecorators({
      ...q,
      pdfLink: buildQuotationPdfLink(q),
    })
  );
  await attachCustomerEmails(decorated);

  return success(res, {
    quotations: decorated,
  });
});
