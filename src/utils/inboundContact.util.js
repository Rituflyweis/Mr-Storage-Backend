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

const PHONE_IN_TEXT_RE = [
  /\b(?:\+?1[-.\s]?)?\(?(\d{3})\)?[-.\s]?(\d{3})[-.\s]?(\d{4})\b/,
  /\b(\d{3})[-.\s](\d{3})[-.\s](\d{4})\b/,
]

/** US only: exactly 10-digit national number stored with countryCode +1. */
const extractPhoneFromText = (text) => {
  const t = String(text || '').trim()
  if (!t) return null

  for (const re of PHONE_IN_TEXT_RE) {
    const match = t.match(re)
    if (!match) continue
    const national = digitsOnly(match[0])
    if (national.length === 10 || (national.length === 11 && national.startsWith('1'))) {
      const num = national.length === 11 ? national.slice(1) : national
      return { number: num, countryCode: '+1' }
    }
  }

  const hasEmail = Boolean(extractEmailFromText(t))
  const looksLikeBuildingSpec = t.length > 50 && /\d+\s*[x×]\s*\d+/i.test(t)
  if (hasEmail || looksLikeBuildingSpec || t.length > 80) {
    return null
  }

  const digits = digitsOnly(t)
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

const NAME_WORD = /^[a-zA-Z][a-zA-Z'.-]*$/

/** Sign-off / intro patterns in long Messenger bubbles (e.g. "thanks Scott", "I'm Jane Doe"). */
const extractVolunteeredNameFromText = (text) => {
  const t = String(text || '').trim()
  if (!t) return null

  const patterns = [
    /(?:thanks|thank you|thx|regards|cheers)[,.]?\s+([A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*)?)\s*$/i,
    /(?:^|\s)(?:i'?m|i am|my name is|this is)\s+([A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*){0,3})\b/i,
    /(?:^|\n)\s*[-–]\s*([A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*)?)\s*$/i,
  ]

  for (const re of patterns) {
    const m = t.match(re)
    if (!m?.[1]) continue
    const candidate = m[1].trim()
    const words = candidate.split(/\s+/).filter(Boolean)
    if (!words.length || words.length > 4) continue
    if (words.some((w) => isGreetingStoredName(w))) continue
    if (!words.every((w) => NAME_WORD.test(w))) continue
    return splitPersonName(candidate)
  }
  return null
}

/** When Sam didn't parse a name but the user sent a short name-like reply. */
const inferNameFromMessage = (text) => {
  const t = String(text || '').trim()
  if (!t) return null

  const fromLong = extractVolunteeredNameFromText(t)
  if (fromLong?.firstName) return fromLong

  if (t.length > 80) return null
  if (t.includes('@') || extractEmailFromText(t) || extractPhoneFromText(t)) return null
  if (/\d/.test(t)) return null
  const words = t.split(/\s+/).filter(Boolean)
  if (words.length < 1 || words.length > 5) return null
  if (words.length === 1 && isGreetingStoredName(words[0])) return null
  if (!words.every((w) => NAME_WORD.test(w))) return null
  return splitPersonName(t)
}

/** Any contact clue in a single customer bubble (project-first or contact phase). */
const messageVolunteersContact = (text) => {
  const t = String(text || '').trim()
  if (!t) return false
  if (extractEmailFromText(t)) return true
  if (extractPhoneFromText(t)) return true
  if (inferNameFromMessage(t)?.firstName) return true
  return false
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
  extractVolunteeredNameFromText,
  messageVolunteersContact,
  buildContactPatchFromTurn,
}