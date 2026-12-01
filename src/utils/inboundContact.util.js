const { digitsOnly } = require('./normalizePhone')

const PLACEHOLDER_CONTACT_NAMES = new Set(['facebook', 'caller', 'guest'])

/** Short replies that must never become CRM first names (common Messenger openers). */
const GREETING_NOT_NAMES = new Set([
  'hi',
  'hey',
  'hello',
  'hola',
  'howdy',
  'yo',
  'sup',
  'ok',
  'okay',
  'yes',
  'no',
  'y',
  'n',
  'thanks',
  'thank',
  'thx',
  'test',
  'help',
])

const looksLikeEmail = (value) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim())

const extractEmailFromText = (text) => {
  const match = String(text || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)
  return match ? match[0].toLowerCase() : ''
}

/** US only: exactly 10-digit national number stored with countryCode +1. */
const extractPhoneFromText = (text) => {
  const digits = digitsOnly(text)
  if (!digits) return null
  let national = digits
  if (national.length === 11 && national.startsWith('1')) {
    national = national.slice(1)
  }
  if (national.length !== 10) return null
  return { number: national, countryCode: '+1' }
}

const looksLikePhoneAttempt = (text) => {
  const t = String(text || '').trim()
  if (!t || extractEmailFromText(t)) return false
  return digitsOnly(t).length >= 6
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

const isGreetingStoredName = (firstName) =>
  GREETING_NOT_NAMES.has(String(firstName || '').trim().toLowerCase())

const shouldReplaceStoredName = (customer, nextFirst, nextLast) => {
  if (!nextFirst || isPlaceholderContactName(nextFirst)) return false
  if (isPlaceholderContactName(customer?.firstName)) return true
  if (isGreetingStoredName(customer?.firstName)) return true
  if (nextLast && !String(customer?.lastName || '').trim()) return true
  return false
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

const POST_REQUIREMENTS_LIFECYCLE = new Set([
  'requirements_gathered',
  'quote_ready',
  'quote_sent',
  'negotiation',
  'closed_won',
  'closed_lost',
])

/** After project/requirements are on file, collect name → email → phone (Messenger). */
const shouldCollectMessengerContact = (lead, customer) => {
  if (!customerNeedsMessengerContact(customer)) return false
  const score = lead?.leadScoring || {}
  if (score.requirementsComplete === true) return true
  if (POST_REQUIREMENTS_LIFECYCLE.has(String(lead?.lifecycleStatus || ''))) return true
  return false
}

/** When Sam didn't parse a name but the user sent a short name-like reply. */
const inferNameFromMessage = (text) => {
  const t = String(text || '').trim()
  if (!t || t.length > 80) return null
  if (t.includes('@') || extractEmailFromText(t) || extractPhoneFromText(t)) return null
  if (/\d/.test(t)) return null
  const words = t.split(/\s+/).filter(Boolean)
  if (words.length < 1 || words.length > 5) return null
  if (words.length === 1 && isGreetingStoredName(words[0])) return null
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

  let nextPhone = ''
  const fromAiDigits = digitsOnly(fromAi.phone)
  if (fromAiDigits.length === 10) nextPhone = fromAiDigits
  if (!nextPhone) {
    const fromText = extractPhoneFromText(customerText)
    if (fromText) nextPhone = fromText.number
  }

  const inferred = inferNameFromMessage(customerText)
  if (inferred?.firstName) {
    const preferInferred =
      !nextFirst ||
      isPlaceholderContactName(customer?.firstName) ||
      isGreetingStoredName(customer?.firstName) ||
      (inferred.lastName && (isGreetingStoredName(nextFirst) || isGreetingStoredName(customer?.firstName)))
    if (preferInferred) {
      nextFirst = inferred.firstName
      if (inferred.lastName) nextLast = inferred.lastName
    }
  } else if (!nextFirst && isPlaceholderContactName(customer?.firstName)) {
    // no-op: do not infer greetings
  }

  const namePatch = {}
  if (shouldReplaceStoredName(customer, nextFirst, nextLast)) {
    namePatch.firstName = nextFirst
    if (nextLast) namePatch.lastName = nextLast
  } else if (nextLast && !customer?.lastName && !isGreetingStoredName(nextLast)) {
    namePatch.lastName = nextLast
  }

  const contactBody = {}
  if (looksLikeEmail(nextEmail) && nextEmail !== String(customer?.email || '').toLowerCase()) {
    contactBody.email = nextEmail
  }
  if (nextPhone.length === 10) {
    contactBody.phone = nextPhone
    contactBody.countryCode = '+1'
  }

  return { namePatch, contactBody }
}

module.exports = {
  PLACEHOLDER_CONTACT_NAMES,
  GREETING_NOT_NAMES,
  looksLikeEmail,
  extractEmailFromText,
  extractPhoneFromText,
  looksLikePhoneAttempt,
  splitPersonName,
  isPlaceholderContactName,
  isGreetingStoredName,
  customerNeedsMessengerContact,
  shouldCollectMessengerContact,
  messengerMissingContactFields,
  inferNameFromMessage,
  buildContactPatchFromTurn,
}