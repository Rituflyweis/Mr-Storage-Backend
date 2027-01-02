// Server-side enforcement of custom role permissions (Admin → Roles).
// Applies only to employees who have a custom role (User.roleRef). Everyone else keeps
// today's behaviour: access by panel role only.
const Role = require('../models/Role')

const ACTIONS = { GET: 'view', HEAD: 'view', POST: 'create', PUT: 'edit', PATCH: 'edit', DELETE: 'delete' }

// First path segment after the panel prefix → permission area on the role.
const AREA_BY_SEGMENT = {
  leads: 'leads', followups: 'leads', meetings: 'customers', 'followup-automation': 'leads',
  estimates: 'leads', 'custom-quotes': 'leads', 'quotes-store': 'leads', quotations: 'leads',
  'change-orders': 'leads', 'email-send-jobs': 'leads', calendar: 'deliveries',
  construction: 'leads', 'project-drawings': 'leads',
  customers: 'customers', 'customer-direct-chat': 'customers',
  'pricing-rules': 'products', products: 'products', smdt: 'products',
  invoices: 'invoices', 'invoice-management': 'invoices', 'payment-schedules': 'invoices', payables: 'invoices',
  expenses: 'financials', costs: 'financials', financial: 'financials', 'financial-extra': 'financials',
  analytics: 'financials', tax: 'financials', payments: 'financials',
  reports: 'reports',
  deliveries: 'deliveries', 'freight-bids': 'deliveries', 'delivery-staff-contacts': 'deliveries',
  carriers: 'deliveries', 'load-planning': 'plant',
  bom: 'plant', bundles: 'plant', 'bundle-plans': 'plant', 'packing-lists': 'plant', 'packing-list-plans': 'plant',
  'shipper-files': 'plant', 'shipper-requests': 'plant', 'material-requests': 'plant', 'mismatch-orders': 'plant',
  vendors: 'plant',
  communication: 'communication', 'team-chat': 'communication', chat: 'communication',
  settings: 'settings', employees: 'employees', roles: 'employees',
}
// Paths every logged-in employee keeps (their home screen, alerts, own profile, file upload).
const ALWAYS_ALLOWED = new Set(['', 'dashboard', 'notifications', 'activity', 'upload', 'uploads', 'auth', 'profile', 'me'])
// Panel-wide area for anything in that panel not listed above.
const PANEL_DEFAULT_AREA = { plant: 'plant', construction: 'construction' }

const PANEL_PREFIXES = ['sales', 'plant', 'construction', 'account', 'common']

const areaForRequest = (originalUrl = '') => {
  const parts = String(originalUrl).split('?')[0].split('/').filter(Boolean) // ['api','plant','bom',...]
  let i = parts[0] === 'api' ? 1 : 0
  let panel = null
  if (PANEL_PREFIXES.includes(parts[i])) { panel = parts[i]; i += 1 }
  const segment = parts[i] || ''
  if (ALWAYS_ALLOWED.has(segment)) return null
  // In the plant panel, "projects" are plant work; in construction, everything is construction.
  if (panel === 'construction') return 'construction'
  if (panel === 'plant' && segment === 'projects') return 'plant'
  return AREA_BY_SEGMENT[segment] || PANEL_DEFAULT_AREA[panel] || null
}

const loadCustomRole = async (roleRef) => {
  if (!roleRef) return null
  return Role.findById(roleRef).select('name permissions').lean()
}

// Returns null when allowed, or a message when the custom role does not allow this request.
const customRoleDenial = (user, method, originalUrl) => {
  const role = user?.customRole
  if (!role) return null
  const area = areaForRequest(originalUrl)
  if (!area) return null
  const action = ACTIONS[String(method).toUpperCase()] || 'view'
  // Searches and exports sent as POST only read data.
  const readOnlyPost = action === 'create' && /\/(search|export|lookup|preview)(\/|$|\?)/.test(originalUrl)
  const need = readOnlyPost ? 'view' : action
  const p = role.permissions?.[area] || {}
  if (p[need]) return null
  return `Your role "${role.name}" does not allow ${need} access to ${area}. Ask an admin to update the role.`
}

module.exports = { areaForRequest, loadCustomRole, customRoleDenial, AREA_BY_SEGMENT }
