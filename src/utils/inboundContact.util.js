const { digitsOnly, normalizePhoneForLookup } = require('./normalizePhone')

const PLACEHOLDER_CONTACT_NAMES = new Set(['facebook', 'caller', 'guest'])

const looksLikeEmail = (value) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim())

const extractEmailFromText = (text) => {
  const match = String(text || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)
  return match ? match[0].toLowerCase() : ''
}

const DIAL_PREFIXES = [
  { code: '+971', digitPrefix: '971', minNational: 8 },
  { code: '+91', digitPrefix: '91', minNational: 10 },
  { code: '+61', digitPrefix: '61', minNational: 9 },
  { code: '+44', digitPrefix: '44', minNational: 10 },
  { code: '+49', digitPrefix: '49', minNational: 10 },
  { code: '+1', digitPrefix: '1', minNational: 10 },
]

const splitE164Digits = (allDigits) => {
  if (!allDigits || allDigits.length < 8) return null
  for (const row of DIAL_PREFIXES) {
    if (!allDigits.startsWith(row.digitPrefix)) continue
    const national = allDigits.slice(row.digitPrefix.length)
    if (national.length >= row.minNational && national.length <= 12) {
      return { countryCode: row.code, number: national }
    }
  }
  return null
}

const extractPhoneFromText = (text) => {
  const raw = String(text || '')
  const e164 = raw.match(/\+\d[\d\s().-]{8,}/)
  if (e164) {
    const parsed = splitE164Digits(digitsOnly(e164[0]))
    if (parsed) return parsed
  }
  const us = raw.match(/\b(\d{3}[-.\s]?\d{3}[-.\s]?\d{4})\b/)
  if (us) {
    const national = digitsOnly(us[1])
    if (national.length === 10) return { number: national, countryCode: '+1' }
  }
  const digits = digitsOnly(raw)
  if (digits.length === 11 && digits.startsWith('1')) {
    return { number: digits.slice(1), countryCode: '+1' }
  }
  if (digits.length === 10) {
    return { number: digits, countryCode: '+1' }
  }
  const { nationalNumber } = normalizePhoneForLookup(digits)
  if (nationalNumber.length >= 7 && nationalNumber.length <= 12) {
    return { countryCode: '+1', number: nationalNumber }
  }
  return null
}

const splitPersonName = (full) => {
  const s = String(full || '').trim()
  if (!s) return { firstName: '', lastName: '' }
  const parts = s.split(/\s+/).filter(Boolean)
  if (parts.length === 1) return { firstName: parts[0], lastName: '' }
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') }
}

const isPlaceholderContactName = (firstName) => {
  const name = String(firstName || '').trim().toLowerCase()
  return !name || PLACEHOLDER_CONTACT_NAMES.has(name)
}

/** Messenger leads need a real name + email + phone (Meta often omits profile name). */
const customerNeedsMessengerContact = (customer) => {
  if (!customer) return true
  if (isPlaceholderContactName(customer.firstName)) return true
  if (!String(customer.email || '').trim()) return true
  if (!String(customer.phone?.number || '').trim()) return true
  return false
}

const messengerMissingContactFields = (customer) => {
  const missing = []
  if (isPlaceholderContactName(customer?.firstName)) missing.push('name')
  if (!String(customer?.email || '').trim()) missing.push('email')
  if (!String(customer?.phone?.number || '').trim()) missing.push('phone')
  return missing
}

/** When Sam didn't parse a name but the user sent a short name-like reply. */
const inferNameFromMessage = (text) => {
  const t = String(text || '').trim()
  if (!t || t.length > 80) return null
  if (t.includes('@') || extractEmailFromText(t) || extractPhoneFromText(t)) return null
  if (/\d/.test(t)) return null
  const words = t.split(/\s+/).filter(Boolean)
  if (words.length < 1 || words.length > 5) return null
  if (!words.every((w) => /^[a-zA-Z][a-zA-Z'.-]*$/.test(w))) return null
  return splitPersonName(t)
}

/**
 * Merge CONTACT_INTERNAL + message text into Customer fields.
 * Caller must save the customer document after (and handle applyCustomerContactUpdate errors).
 */
const buildContactPatchFromTurn = (customer, contactUpdate, customerText = '') => {
  const fromAi = contactUpdate || {}
  let nextFirst = String(fromAi.firstName || '').trim()
  let nextLast = String(fromAi.lastName || '').trim()
  if (nextFirst && !nextLast && nextFirst.includes(' ')) {
    const split = splitPersonName(nextFirst)
    nextFirst = split.firstName
    nextLast = split.lastName
  }

  let nextEmail = String(fromAi.email || '').trim().toLowerCase()
  if (!looksLikeEmail(nextEmail)) {
    const fromText = extractEmailFromText(customerText)
    if (fromText) nextEmail = fromText
  }

  let nextPhone = digitsOnly(fromAi.phone)
  let nextCode = String(fromAi.countryCode || '+1').trim() || '+1'
  if (nextPhone.length < 7) {
    const fromText = extractPhoneFromText(customerText)
    if (fromText) {
      nextPhone = fromText.number
      nextCode = fromText.countryCode
    }
  }

  if (!nextFirst && isPlaceholderContactName(customer?.firstName)) {
    const inferred = inferNameFromMessage(customerText)
    if (inferred?.firstName) {
      nextFirst = inferred.firstName
      if (!nextLast) nextLast = inferred.lastName
    }
  }

  const namePatch = {}
  if (
    nextFirst &&
    !isPlaceholderContactName(nextFirst) &&
    isPlaceholderContactName(customer?.firstName)
  ) {
    namePatch.firstName = nextFirst
    if (nextLast) namePatch.lastName = nextLast
  } else if (nextLast && !customer?.lastName) {
    namePatch.lastName = nextLast
  }

  const contactBody = {}
  if (looksLikeEmail(nextEmail) && nextEmail !== String(customer?.email || '').toLowerCase()) {
    contactBody.email = nextEmail
  }
  if (nextPhone.length >= 7) {
    contactBody.phone = nextPhone
    contactBody.countryCode = nextCode
  }

  return { namePatch, contactBody }
}

module.exports = {
  PLACEHOLDER_CONTACT_NAMES,
  looksLikeEmail,
  extractEmailFromText,
  extractPhoneFromText,
  splitPersonName,
  isPlaceholderContactName,
  customerNeedsMessengerContact,
  messengerMissingContactFields,
  inferNameFromMessage,
  buildContactPatchFromTurn,
}