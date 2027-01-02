const USER_ROLES = ["admin", "sales", "construction", "plant", "account"];
const LEAD_SOURCES = ["chat", "manual", "import", "customer_portal", "call", "messenger", "meta_lead_ads"];
const LEAD_TEMPERATURES = ["hot", "warm", "cold"];

/** Which of the client's businesses a project (lead) belongs to. */
const BUSINESS_UNITS = ["storage_material", "platform", "steel"];
const BUSINESS_UNIT_LABELS = {
  storage_material: "Storage Materials",
  platform: "Platform",
  steel: "Steel Building Depot",
};

/** Staff-uploaded files on the customer record (not project-scoped). */
const CUSTOMER_DOCUMENT_CATEGORIES = [
  "rendering",
  "civil_drawing",
  "site_plan",
  "structural",
  "other",
];

/**
 * Temperature colors / breakdown (not identical to list filter presets).
 * List presets use inclusive UI bands `0_30`, `30_50`, `50_80`, `80_100` (score 80 is in both `50_80` and `80_100`).
 * cold 0–49 | warm 50–79 | hot 80–100
 */
const LEAD_SCORE_TEMPERATURE_BANDS = {
  cold: { min: 0, max: 49 },
  warm: { min: 50, max: 79 },
  hot: { min: 80, max: 100 },
};

const LEAD_SCORE_HOT_MIN = LEAD_SCORE_TEMPERATURE_BANDS.hot.min;
const LEAD_SCORE_WARM_MIN = LEAD_SCORE_TEMPERATURE_BANDS.warm.min;

const resolveLeadTemperatureFromScore = (score = 0) => {
  const n = Math.min(100, Math.max(0, Number(score) || 0));
  if (n >= LEAD_SCORE_HOT_MIN) return "hot";
  if (n >= LEAD_SCORE_WARM_MIN) return "warm";
  return "cold";
};

const SALES_LIFECYCLE_STAGES = [
  "initial_contact",
  "requirements_gathered",
  "proposal_sent",
  "negotiation",
  "deal_closed",
  "payment_done",
  "converted_to_po",
  "sent_to_admin",
];

/** Plant panel stages — set after PO assign; forward-only updates via plant API */
const PLANT_LIFECYCLE_STAGES = [
  "released_to_plant",
  "drawings_received",
  "bom_received",
  "bom_review",
  "material_check",
  "production_planning",
  "fabrication_started",
  "quality_inspection",
  "packing_bundling",
  "shipper_prepared",
  "ready_for_delivery",
  "dispatched",
  "delivered",
];

const LIFECYCLE_STAGES = [...SALES_LIFECYCLE_STAGES, ...PLANT_LIFECYCLE_STAGES];

const CLOSED_STAGES = [
  "deal_closed",
  "payment_done",
  "converted_to_po",
  "sent_to_admin",
  "delivered",
];

/**
 * Won deals for counting and performance (Closed / Closed Won / top performer).
 * A deal stays won after it moves on to the plant and delivery stages, so those
 * count too. (CLOSED_STAGES alone missed every deal already released to plant.)
 * CLOSED_STAGES itself is unchanged for the "open lead" lookups that use $nin.
 */
const WON_STAGES = [...new Set([...CLOSED_STAGES, ...PLANT_LIFECYCLE_STAGES])];

/** Lifecycle stages that allow sales to raise a PO order */
const PO_RAISE_ELIGIBLE_LIFECYCLE_STAGES = [
  "proposal_sent",
  "negotiation",
  "deal_closed",
  "payment_done",
];

/** Minimum lifecycle stage required to create an invoice on a lead */
const INVOICE_CREATE_MIN_LIFECYCLE_STAGE = "proposal_sent";

const PRIORITY_LEVELS = ["low", "medium", "high", "urgent"];
const QUOTATION_STATUSES = ["draft", "sent", "accepted", "rejected"];
const INVOICE_STATUSES = ["draft", "sent", "paid", "overdue", "cancelled"];
/** Customer-submitted payment receipt review state — independent of invoice.status (invoice only
 * flips to 'paid' once admin/sales verifies the proof). */
const PAYMENT_PROOF_STATUSES = [
  "none",
  "pending_review",
  "verified",
  "rejected",
];
/** Line-item markup/tax input mode: percentage (of rate / line subtotal) or flat amount */
const INVOICE_VALUE_TYPES = ['percentage', 'amount']
const PAYMENT_METHODS = ['cash', 'bank_transfer', 'credit_card', 'upi', 'cheque', 'other']
/** Who the invoice bills — the customer (revenue) vs money the company owes a vendor/carrier (expense). */
const INVOICE_TYPES = ['customer', 'vendor', 'freight_carrier']
const INVOICE_CATEGORIES = ['product', 'service', 'other']
/** Accounts-payable workflow for vendor / freight_carrier invoices (not customer AR). */
const PAYABLE_WORKFLOW_STATUSES = [
  'pending_admin_approval',
  'approved_for_payment',
  'rejected',
  'paid',
  'unpaid',
]
const PAYABLE_SOURCES = ['acceptance_upload', 'admin_manual', 'account_misc']
const PAYABLE_COMMENT_AUTHOR_ROLES = ['admin', 'account']
const FOLLOW_UP_STATUSES = ['pending', 'completed']
const FOLLOW_UP_MODES = ['call', 'email', 'meeting', 'sms']
const MEETING_MODES = ['online', 'offline']
const MEETING_STATUSES = ['scheduled', 'completed', 'cancelled', 'rescheduled']
const ESCALATION_STATUSES = ['pending', 'resolved']
const PO_STATUSES = ['pending', 'approved', 'rejected']
const PAYMENT_AMOUNT_TYPES = ['percentage', 'fixed']
const PAYMENT_STAGE_STATUSES = ['pending', 'invoiced', 'paid', 'overdue']
const ASSIGN_METHODS = ['auto', 'manual']

const AUDIT_TYPES = [
  "lead",
  "invoice",
  "quotation",
  "meeting",
  "followup",
  "user",
  "escalation",
  "po",
  "chat",
  "activity",
  "plant",
  "smdt",
  "payment",
  "auth",
  "construction",
  "customer",
];

const AUDIT_ACTIONS = {
  LEAD_CREATED: "lead.created",
  LEAD_ASSIGNED_AUTO: "lead.assigned.auto",
  LEAD_ASSIGNED_MANUAL: "lead.assigned.manual",
  LEAD_QUOTE_READY: "lead.quote_ready",
  LEAD_HANDED_TO_SALES: "lead.handed_to_sales",
  CALL_STARTED: "call.started",
  CALL_ENDED: "call.ended",
  LEAD_LIFECYCLE_UPDATED: "lead.lifecycle_updated",
  LEAD_RELEASED_TO_PLANT: "lead.released_to_plant",
  LEAD_ESCALATED: "lead.escalated",
  LEAD_PO_RAISED: "lead.po_raised",
  LEAD_PO_APPROVED: "lead.po_approved",
  LEAD_PO_REJECTED: "lead.po_rejected",
  LEAD_EDITED: "lead.edited",
  LEAD_TEMPERATURE_UPDATED: "lead.temperature_updated",
  LEAD_TERMINATED: "lead.terminated",
  LEAD_ARCHIVED: "lead.archived",
  LEAD_UNARCHIVED: "lead.unarchived",
  LEAD_DELETED: "lead.deleted",
  LEAD_NOTE_ADDED: "lead.note_added",
  LEAD_NOTE_UPDATED: "lead.note_updated",
  LEAD_NOTE_DELETED: "lead.note_deleted",
  BUILDINGS_CREATED: "lead.buildings_created",
  BUILDINGS_SYNCED: "lead.buildings_synced",
  DRAWING_UPLOADED: "drawing.uploaded",
  DRAWING_REVIEWED: "drawing.reviewed",
  BOM_APPROVED: "bom.approved",
  BOM_REJECTED: "bom.rejected",
  BOM_JOB_STARTED: "bom.job_started",
  BOM_JOB_COMPLETED: "bom.job_completed",
  BOM_JOB_FAILED: "bom.job_failed",
  BOM_CONFIRMED: "bom.confirmed",
  CONSOLIDATED_BOM_GENERATED: "consolidated_bom.generated",
  CONSOLIDATED_BOM_SENT: "consolidated_bom.sent",
  SHIPPER_FILE_SUBMITTED: "shipper.file_submitted",
  ALL_SHIPPERS_SUBMITTED: "shipper.all_submitted",
  SHIPPER_REQUEST_APPROVED: "shipper.request_approved",
  SHIPPER_REQUEST_REJECTED: "shipper.request_rejected",
  SHIPPER_RESUBMIT_REQUESTED: "shipper.resubmit_requested",
  BUNDLE_PLAN_GENERATED: "bundle_plan.generated",
  QUOTATION_CREATED: "quotation.created",
  QUOTATION_SENT: "quotation.sent",
  QUOTATION_ACCEPTED: "quotation.accepted",
  QUOTATION_REJECTED: "quotation.rejected",
  QUOTATION_EDITED: "quotation.edited",
  QUOTATION_DELETED: "quotation.deleted",
  QUOTATION_SUBMITTED_FOR_APPROVAL: "quotation.submitted_for_approval",
  QUOTATION_APPROVED: "quotation.approved",
  QUOTATION_APPROVAL_REJECTED: "quotation.approval_rejected",
  INVOICE_CREATED: "invoice.created",
  INVOICE_SUBMITTED_FOR_APPROVAL: "invoice.submitted_for_approval",
  INVOICE_APPROVED: "invoice.approved",
  INVOICE_REJECTED: "invoice.rejected",
  INVOICE_SENT: "invoice.sent",
  INVOICE_PAID: "invoice.paid",
  INVOICE_FOLLOWUP_SENT: "invoice.follow_up_sent",
  INVOICE_EDITED: "invoice.edited",
  PAYMENT_PROOF_SUBMITTED: "invoice.payment_proof_submitted",
  PAYMENT_PROOF_VERIFIED: "invoice.payment_proof_verified",
  PAYMENT_PROOF_REJECTED: "invoice.payment_proof_rejected",
  PAYMENT_STAGE_INVOICED: "payment.stage_invoiced",
  PAYMENT_STAGE_PAID: "payment.stage_paid",
  PAYMENT_SCHEDULE_UPDATED: "payment.schedule_updated",
  MEETING_CREATED: "meeting.created",
  MEETING_EDITED: "meeting.edited",
  MEETING_COMPLETED: "meeting.completed",
  FOLLOWUP_CREATED: "followup.created",
  FOLLOWUP_COMPLETED: "followup.completed",
  FOLLOWUP_CONFIG_UPDATED: "followup.config_updated",
  FOLLOWUP_AUTO_SENT: "followup.auto_sent",
  FOLLOWUP_AUTO_FAILED: "followup.auto_failed",
  FOLLOWUP_TEMPLATE_CREATED: "followup.template_created",
  FOLLOWUP_TEMPLATE_UPDATED: "followup.template_updated",
  FOLLOWUP_TEMPLATE_DELETED: "followup.template_deleted",
  ESCALATION_CREATED: "escalation.created",
  ESCALATION_RESOLVED: "escalation.resolved",
  USER_CREATED: "user.created",
  USER_UPDATED: "user.updated",
  USER_PASSWORD_RESET: "user.password_reset",
  USER_DELETED: "user.deleted",
  ADMIN_MAIN_ASSIGNED: "admin.main_assigned",
  ADMIN_CREATED: "admin.created",
  ADMIN_UPDATED: "admin.updated",
  ADMIN_STATUS_TOGGLED: "admin.status_toggled",
  ADMIN_DELETED: "admin.deleted",
  DOCUMENT_ADDED: "lead.document_added",
  DOCUMENT_REMOVED: "lead.document_removed",
  BUDGET_SET: "lead.budget_set",
  CUSTOMER_CREATED: "customer.created",
  CUSTOMER_UPDATED: "customer.updated",
  CUSTOMER_DOCUMENT_ADDED: "customer.document_added",
  CUSTOMER_DOCUMENT_REMOVED: "customer.document_removed",
  CUSTOMER_DEACTIVATED: "customer.deactivated",
  CUSTOMER_ACTIVATED: "customer.activated",
  CUSTOMER_PROJECT_CREATED: "customer.project_created",
  ACTIVITY_LOGGED: "activity.logged",
  CHAT_ENDED: "chat.ended",
  CHAT_REOPENED: "chat.reopened",
  CHAT_STAFF_TAKEOVER: "chat.staff_takeover",

  VENDOR_CREATED: "vendor.created",
  VENDOR_UPDATED: "vendor.updated",
  CARRIER_CREATED: "carrier.created",
  CARRIER_UPDATED: "carrier.updated",
  DELIVERY_CREATED: "delivery.created",
  DELIVERY_EDITED: "delivery.edited",
  DELIVERY_RESCHEDULED: "delivery.rescheduled",
  DELIVERY_REMINDER_SENT: "delivery.reminder_sent",
  DELIVERY_MARKED_DELIVERED: "delivery.marked_delivered",
  DELIVERY_CALLBACK_REQUESTED: "delivery.callback_requested",
  DELIVERY_CONFIRMATION_SENT: "delivery.confirmation_sent",
  FREIGHT_BIDS_SENT: "freight_bids.sent",
  FREIGHT_BID_SUBMITTED: "freight_bid.submitted",
  ALL_FREIGHT_BIDS_SUBMITTED: "freight_bids.all_submitted",
  FREIGHT_BID_SELECTED: "freight_bid.selected",
  FREIGHT_BID_RESUBMIT_REQUESTED: "freight_bid.resubmit_requested",

  SMDT_BULK_UPLOADED: "smdt.bulk_uploaded",
  SMDT_ITEM_ADDED: "smdt.item_added",
  SMDT_ITEM_UPDATED: "smdt.item_updated",
  SMDT_ITEM_DELETED: "smdt.item_deleted",

  // Backward-compatible alias; remove after payment schedule migration is complete.
  PAYMENT_MARKED_PAID: "payment.stage_paid",

  AUTH_LOGIN_SUCCESS: "auth.login.success",
  AUTH_LOGIN_FAILED: "auth.login.failed",
  AUTH_LOGOUT: "auth.logout",
  AUTH_PASSWORD_CHANGED: "auth.password.changed",
  AUTH_PROFILE_UPDATED: "auth.profile.updated",

  CUSTOMER_LOGIN_SUCCESS: "customer.login.success",
  CUSTOMER_LOGIN_FAILED: "customer.login.failed",
  CUSTOMER_PROFILE_UPDATED: "customer.profile.updated",

  CONSTRUCTION_TASK_CREATED: "construction.task.created",
  CONSTRUCTION_TASK_UPDATED: "construction.task.updated",
  CONSTRUCTION_TASK_DELETED: "construction.task.deleted",
  CONSTRUCTION_WORK_LOG_CREATED: "construction.work_log.created",
  CONSTRUCTION_MILESTONE_CREATED: "construction.milestone.created",
  CONSTRUCTION_MILESTONE_UPDATED: "construction.milestone.updated",
  CONSTRUCTION_PROJECT_STEP_UPDATED: "construction.project_step.updated",
  CONSTRUCTION_DELIVERY_CREATED: "construction.delivery.created",
  CONSTRUCTION_MATERIAL_REQUEST_CREATED: "construction.material_request.created",
  CONSTRUCTION_BUNDLE_MISMATCH_REPORTED: "construction.bundle_mismatch.reported",
  PLANT_MISMATCH_ORDER_STATUS_UPDATED: "plant.mismatch_order.status_updated",

  ENTITY_CREATED: "entity.created",
  ENTITY_UPDATED: "entity.updated",
  ENTITY_DELETED: "entity.deleted",
};

const BUILDING_STATUSES = [
  "pending",
  "drawing_pending",
  "drawing_uploaded",
  "drawing_approved",
  "drawing_rejected",
  "bom_pending",
  "bom_approved",
  "bom_confirmed",
  "completed",
];

const DRAWING_STATUSES = ["pending_review", "approved", "rejected"];

const VENDOR_STATUSES = ['active', 'inactive']
const VENDOR_TYPES = ['steel', 'insulation', 'panels', 'trim', 'hardware', 'other']
// Delivery.materialType has no enum today (free text, entered per-delivery) — real DB values
// are inconsistent comma-joined strings. This is a starter dropdown list for the "Material
// Category" filter, not an enforced schema constraint; existing free-text data isn't migrated.
const DELIVERY_MATERIAL_CATEGORIES = ['Primary Steel', 'Secondary Steel', 'Doors', 'Trim', 'Hardware']
// Delivery.loadingEquipment has no enum either (free-text array) — real DB data today only
// has "Crane". Starter dropdown list for the "Equipment Required" filter, same caveat as above.
const DELIVERY_EQUIPMENT_OPTIONS = ['Crane', 'Forklift', 'Flatbed Truck', 'Hydraulic Lift', 'Pallet Jack']
const SHIPPER_REQUEST_STATUSES = [
  "sent",
  "submitted",
  "comparison_processing",
  "comparison_completed",
  "comparison_failed",
  "approved",
  "rejected",
  "resubmit_requested",
];
const ACTIVE_SHIPPER_REQUEST_STATUSES = [
  "sent",
  "submitted",
  "comparison_processing",
  "comparison_completed",
  "comparison_failed",
  "resubmit_requested",
];

const CARRIER_STATUSES = ['active', 'inactive']
const FREIGHT_BID_STATUSES = ['sent', 'submitted', 'resubmit_requested', 'selected', 'rejected', 'expired']
const ACTIVE_FREIGHT_BID_STATUSES = ['sent', 'submitted', 'resubmit_requested']
const BUNDLE_PLAN_STATUSES = ['draft', 'generated', 'confirmed', 'cancelled']
const BUNDLE_STATUSES = ['draft', 'confirmed', 'assigned_to_truck', 'staged', 'loaded']
const PACKING_LIST_PLAN_STATUSES = ['draft', 'generated', 'confirmed', 'cancelled']
const PACKING_LIST_STATUSES = ['draft', 'confirmed', 'ready', 'loading', 'delivery_created', 'dispatched', 'delivered', 'cancelled']
const TRUCK_TYPES = ['SEMI_53', 'HOTSHOT_40']
// Fulfillment sub-flow (once a delivery is confirmed/carrier-selected) — the granular steps a
// plant-panel dropdown walks through in order: material_prepared -> ... -> delivered.
const DELIVERY_FULFILLMENT_STATUSES = [
  'material_prepared', 'loaded', 'picked_up', 'in_transit', 'staged', 'dispatched_to_site', 'delivered',
]
const DELIVERY_STATUSES = [
  'draft', 'bidding_sent', 'carrier_selected', 'scheduled', 'confirmed',
  ...DELIVERY_FULFILLMENT_STATUSES,
  'partial_received', 'received', 'delayed', 'cancelled', 'rescheduled',
]

const SMDT_COST_UNITS = ["FT", "LB", "EA"];

const SMDT_CATEGORIES = [
  "Insulation",
  "Joist",
  "Panels",
  "TRIM",
  "Mastic",
  "Screws",
  "ABolts",
  "CLIPS",
  "Cable",
  "Flange_Brace",
  "Jambs",
  "DCOL",
  "ZGIRT",
  "OPEN CHANNEL",
  "EaveStruts",
  "ACCESSORIES",
  "SKTLIGHT",
  "ANGL1",
  "TS_PANEL",
  "frames",
];

const BOM_JOB_STATUSES = ["queued", "processing", "completed", "failed"];
const BOM_FILE_FORMATS = ["ods", "xlsx", "xls", "out", "txt"];
const BOM_MATCH_STATUSES = ["matched", "unmatched", "ambiguous", "skipped"];
const BOM_MATCH_CONFIDENCE = [
  "exact",
  "part_alias",
  "color_fallback",
  "part_only",
  "none",
];
const BOM_ITEM_FILTERS = ["all", "unpriced", "frames", "matched", "bom_priced"];
const BOM_PRICE_SOURCES = ["smdt", "bom", "manual"];

const CONSOLIDATED_BOM_STATUSES = [
  "draft",
  "sent_to_vendor",
  "vendor_submitted",
  "approved",
];

// Backward-compatible alias for old model/controller usage during migration.
const PAYMENT_ITEM_STATUSES = PAYMENT_STAGE_STATUSES;

module.exports = {
  WON_STAGES,
  USER_ROLES,
  LEAD_SOURCES,
  LEAD_TEMPERATURES,
  BUSINESS_UNITS,
  BUSINESS_UNIT_LABELS,
  CUSTOMER_DOCUMENT_CATEGORIES,
  LEAD_SCORE_TEMPERATURE_BANDS,
  LEAD_SCORE_HOT_MIN,
  LEAD_SCORE_WARM_MIN,
  resolveLeadTemperatureFromScore,
  SALES_LIFECYCLE_STAGES,
  PLANT_LIFECYCLE_STAGES,
  LIFECYCLE_STAGES,
  CLOSED_STAGES,
  PO_RAISE_ELIGIBLE_LIFECYCLE_STAGES,
  INVOICE_CREATE_MIN_LIFECYCLE_STAGE,
  PRIORITY_LEVELS,
  QUOTATION_STATUSES,
  INVOICE_STATUSES,
  PAYMENT_PROOF_STATUSES,
  INVOICE_VALUE_TYPES,
  PAYMENT_METHODS,
  INVOICE_TYPES,
  INVOICE_CATEGORIES,
  PAYABLE_WORKFLOW_STATUSES,
  PAYABLE_SOURCES,
  PAYABLE_COMMENT_AUTHOR_ROLES,
  FOLLOW_UP_STATUSES,
  FOLLOW_UP_MODES,
  MEETING_MODES,
  MEETING_STATUSES,
  ESCALATION_STATUSES,
  PO_STATUSES,
  PAYMENT_AMOUNT_TYPES,
  PAYMENT_STAGE_STATUSES,
  PAYMENT_ITEM_STATUSES,
  ASSIGN_METHODS,
  AUDIT_TYPES,
  AUDIT_ACTIONS,
  BUILDING_STATUSES,
  DRAWING_STATUSES,
  VENDOR_STATUSES,
  VENDOR_TYPES,
  DELIVERY_MATERIAL_CATEGORIES,
  DELIVERY_EQUIPMENT_OPTIONS,
  SHIPPER_REQUEST_STATUSES,
  ACTIVE_SHIPPER_REQUEST_STATUSES,
  CARRIER_STATUSES,
  FREIGHT_BID_STATUSES,
  ACTIVE_FREIGHT_BID_STATUSES,
  BUNDLE_PLAN_STATUSES,
  BUNDLE_STATUSES,
  PACKING_LIST_PLAN_STATUSES,
  PACKING_LIST_STATUSES,
  TRUCK_TYPES,
  DELIVERY_STATUSES,
  DELIVERY_FULFILLMENT_STATUSES,
  SMDT_COST_UNITS,
  SMDT_CATEGORIES,
  BOM_JOB_STATUSES,
  BOM_FILE_FORMATS,
  BOM_MATCH_STATUSES,
  BOM_MATCH_CONFIDENCE,
  BOM_ITEM_FILTERS,
  BOM_PRICE_SOURCES,
  CONSOLIDATED_BOM_STATUSES,
};
