const Customer = require('../models/Customer')
const { applyCustomerSourceScope } = require('./customerImportScope')

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Case-insensitive "contains" search across the fields people type into a customer picker. */
const buildCustomerTextSearch = (search) => {
  const q = String(search || '').trim()
  if (!q) return null
  const regex = new RegExp(escapeRegex(q), 'i')
  const digits = q.replace(/\D/g, '')
  const or = [
    { firstName: regex },
    { lastName: regex },
    { company: regex },
    { email: regex },
    { customerId: regex },
  ]
  if (digits.length >= 3) or.push({ 'phone.number': new RegExp(escapeRegex(digits)) })
  return { $or: or }
}

/**
 * Customer picker lookup (Add New Lead, etc.). Searches every real customer — not just
 * customers with a PO or customers already assigned to this rep — so staff pick the
 * existing record instead of creating a duplicate.
 */
const lookupCustomers = async ({ search, limit = 20 } = {}) => {
  const filter = applyCustomerSourceScope({}, {})
  const text = buildCustomerTextSearch(search)
  if (text) filter.$and = [...(filter.$and || []), text]
  const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50)
  const [customers, total] = await Promise.all([
    Customer.find(filter)
      .select('_id customerId firstName lastName company email phone isActive createdAt')
      .sort({ createdAt: -1 })
      .limit(parsedLimit)
      .lean(),
    Customer.countDocuments(filter),
  ])
  return {
    customers: customers.map((c) => ({
      ...c,
      customerName: [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || c.company || c.customerId,
    })),
    total,
  }
}

const maskEmail = (email) => {
  if (!email || !String(email).includes('@')) return email ? '•••' : null
  const [user, domain] = String(email).split('@')
  return `${user.slice(0, 1)}•••@${domain}`
}
const maskPhone = (phone) => {
  if (!phone) return phone
  const digits = String(phone.number || '').replace(/\D/g, '')
  return { countryCode: phone.countryCode || '', number: digits ? `•••${digits.slice(-2)}` : '' }
}

/**
 * Sales version of the picker: still searches every customer (so reps attach the lead to the
 * existing record instead of creating a duplicate), but only the rep's own customers come back
 * with full email/phone. Others show name, company and customer ID, with contacts masked.
 */
const lookupCustomersForSalesRep = async ({ search, limit, visibleCustomerIds = [] }) => {
  const data = await lookupCustomers({ search, limit })
  const mine = new Set(visibleCustomerIds.map(String))
  data.customers = data.customers.map((c) => {
    const isMine = mine.has(String(c._id))
    return isMine ? { ...c, isMine } : { ...c, isMine, email: maskEmail(c.email), phone: maskPhone(c.phone) }
  })
  return data
}

module.exports = { escapeRegex, buildCustomerTextSearch, lookupCustomers, lookupCustomersForSalesRep }
