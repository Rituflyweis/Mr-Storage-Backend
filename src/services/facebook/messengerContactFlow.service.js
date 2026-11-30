const Customer = require('../../models/Customer')
const { applyCustomerContactUpdate } = require('../../utils/customerContactUpdate')
const {
  buildContactPatchFromTurn,
  looksLikeEmail,
  extractEmailFromText,
  extractPhoneFromText,
  isPlaceholderContactName,
} = require('../../utils/inboundContact.util')
const { digitsOnly } = require('../../utils/normalizePhone')

const AFFIRMATIVE = /^(yes|yep|yeah|y|correct|confirm|confirmed|ok|okay|that's right|thats right|sure)\b/i
const NEGATIVE = /^(no|nope|nah|n|wrong|incorrect|change|different)\b/i

/** ITU prefixes we see often (US default). Longer codes first when matching digits. */
const DIAL_PREFIXES = [
  { code: '+971', digitPrefix: '971', minNational: 8 },
  { code: '+91', digitPrefix: '91', minNational: 10 },
  { code: '+61', digitPrefix: '61', minNational: 9 },
  { code: '+44', digitPrefix: '44', minNational: 10 },
  { code: '+49', digitPrefix: '49', minNational: 10 },
  { code: '+1', digitPrefix: '1', minNational: 10 },
]

const formatPhoneForConfirm = (countryCode, number) => {
  const cc = countryCode || '+1'
  const n = digitsOnly(number)
  if (cc === '+1' && n.length === 10) {
    return `${cc} (${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}`
  }
  return `${cc} ${n}`
}

const parseInternationalPhone = (text) => {
  const fromUtil = extractPhoneFromText(text)
  if (fromUtil) return fromUtil

  const raw = String(text || '').trim()
  const plusChunk = raw.match(/\+[\d\s().-]+/)
  if (!plusChunk) return null

  const all = digitsOnly(plusChunk[0])
  if (all.length < 8) return null

  for (const row of DIAL_PREFIXES) {
    if (!all.startsWith(row.digitPrefix)) continue
    const national = all.slice(row.digitPrefix.length)
    if (national.length >= row.minNational && national.length <= 12) {
      return { countryCode: row.code, number: national }
    }
  }

  return null
}

const findEmailTakenByOther = async (email, customerId) => {
  if (!looksLikeEmail(email)) return null
  return Customer.findOne({
    email: email.toLowerCase(),
    _id: { $ne: customerId },
  })
    .select('_id customerId')
    .lean()
}

const findPhoneTakenByOther = async (number, customerId) => {
  const n = digitsOnly(number)
  if (n.length < 7) return null
  return Customer.findOne({
    'phone.number': n,
    _id: { $ne: customerId },
  })
    .select('_id customerId')
    .lean()
}

const clearDraft = (customer) => {
  customer.messengerContactDraft = undefined
  customer.markModified('messengerContactDraft')
}

const setDraft = (customer, draft) => {
  customer.messengerContactDraft = { ...draft, askedAt: new Date() }
  customer.markModified('messengerContactDraft')
}

const commitDraft = async (customer) => {
  const draft = customer.messengerContactDraft
  if (!draft?.field || !draft.value) return { ok: false, reason: 'no_draft' }

  if (draft.field === 'email') {
    const taken = await findEmailTakenByOther(draft.value, customer._id)
    if (taken) {
      clearDraft(customer)
      await customer.save()
      return {
        ok: false,
        userMessage:
          'That email is already associated with another customer in our system. Please send a different email address.',
      }
    }
    const applied = await applyCustomerContactUpdate(customer, { email: draft.value })
    if (applied.error) {
      clearDraft(customer)
      await customer.save()
      return {
        ok: false,
        userMessage:
          'That email is already associated with another customer in our system. Please send a different email address.',
      }
    }
  }

  if (draft.field === 'phone') {
    const taken = await findPhoneTakenByOther(draft.value, customer._id)
    if (taken) {
      clearDraft(customer)
      await customer.save()
      return {
        ok: false,
        userMessage:
          'That phone number is already associated with another customer in our system. Please send a different number.',
      }
    }
    const applied = await applyCustomerContactUpdate(customer, {
      phone: draft.value,
      countryCode: draft.countryCode || '+1',
    })
    if (applied.error) {
      clearDraft(customer)
      await customer.save()
      return { ok: false, userMessage: applied.error }
    }
  }

  clearDraft(customer)
  await customer.save()
  return { ok: true }
}

/**
 * YES/NO step before Sam — returns a reply to send when handled.
 */
const handlePendingConfirmation = async (customer, text) => {
  const draft = customer.messengerContactDraft
  if (!draft?.field) return { handled: false }

  const t = String(text || '').trim()

  if (AFFIRMATIVE.test(t)) {
    const result = await commitDraft(customer)
    if (!result.ok) {
      return { handled: true, reply: result.userMessage }
    }
    const refreshed = await Customer.findById(customer._id).lean()
    return {
      handled: true,
      reply: `Thanks — we've saved that ${draft.field === 'email' ? 'email' : 'phone number'}.`,
      customer: refreshed,
    }
  }

  if (NEGATIVE.test(t)) {
    clearDraft(customer)
    await customer.save()
    const ask =
      draft.field === 'email'
        ? 'No problem. Please send the correct email address.'
        : 'No problem. Please send the correct phone number (include country code, e.g. +1 for US).'
    return { handled: true, reply: ask, customer: customer.toObject() }
  }

  // New email/phone while confirm pending → replace draft
  if (draft.field === 'email') {
    const nextEmail = extractEmailFromText(t)
    if (nextEmail && nextEmail !== draft.value) {
      setDraft(customer, { field: 'email', value: nextEmail })
      await customer.save()
      return {
        handled: true,
        reply: `Please confirm: is ${nextEmail} the correct email? Reply YES to save or NO to change it.`,
      }
    }
  }
  if (draft.field === 'phone') {
    const parsed = parseInternationalPhone(t)
    if (parsed) {
      setDraft(customer, {
        field: 'phone',
        value: parsed.number,
        countryCode: parsed.countryCode,
      })
      await customer.save()
      const label = formatPhoneForConfirm(parsed.countryCode, parsed.number)
      return {
        handled: true,
        reply: `Please confirm: is ${label} the correct phone number? Reply YES to save or NO to change it.`,
      }
    }
  }

  const label =
    draft.field === 'email'
      ? draft.value
      : formatPhoneForConfirm(draft.countryCode, draft.value)
  return {
    handled: true,
    reply: `Please confirm: is ${label} correct? Reply YES to save or NO to enter a different ${draft.field === 'email' ? 'email' : 'phone number'}.`,
  }
}

/**
 * After Sam turn: apply name immediately; stage email/phone for confirmation.
 */
const applyMessengerContactFromTurn = async (customerId, contactUpdate, customerText) => {
  const customer = await Customer.findById(customerId)
  if (!customer) return { customer: null, confirmReply: null }

  const { namePatch, contactBody } = buildContactPatchFromTurn(customer, contactUpdate, customerText)

  if (namePatch.firstName) customer.firstName = namePatch.firstName
  if (namePatch.lastName) customer.lastName = namePatch.lastName

  let confirmReply = null

  if (contactBody.email && contactBody.email !== String(customer.email || '').toLowerCase()) {
    const taken = await findEmailTakenByOther(contactBody.email, customer._id)
    if (taken) {
      confirmReply =
        'That email is already associated with another customer in our system. Please send a different email address.'
    } else {
      setDraft(customer, { field: 'email', value: contactBody.email })
      confirmReply = `Please confirm: is ${contactBody.email} the correct email? Reply YES to save or NO to change it.`
    }
  } else if (contactBody.phone) {
    const parsed =
      parseInternationalPhone(customerText) ||
      { number: contactBody.phone, countryCode: contactBody.countryCode || '+1' }
    const taken = await findPhoneTakenByOther(parsed.number, customer._id)
    if (taken) {
      confirmReply =
        'That phone number is already associated with another customer in our system. Please send a different number.'
    } else {
      setDraft(customer, {
        field: 'phone',
        value: parsed.number,
        countryCode: parsed.countryCode || '+1',
      })
      const label = formatPhoneForConfirm(parsed.countryCode, parsed.number)
      confirmReply = `Please confirm: is ${label} the correct phone number? Reply YES to save or NO to change it.`
    }
  }

  // Also catch phone-only user message without AI contactBody
  if (!confirmReply && !customer.messengerContactDraft?.field) {
    const parsed = parseInternationalPhone(customerText)
    const missingPhone = !String(customer.phone?.number || '').trim()
    const missingEmail = !String(customer.email || '').trim()
    if (parsed && missingPhone && !extractEmailFromText(customerText)) {
      const taken = await findPhoneTakenByOther(parsed.number, customer._id)
      if (taken) {
        confirmReply =
          'That phone number is already associated with another customer in our system. Please send a different number.'
      } else {
        setDraft(customer, {
          field: 'phone',
          value: parsed.number,
          countryCode: parsed.countryCode,
        })
        confirmReply = `Please confirm: is ${formatPhoneForConfirm(parsed.countryCode, parsed.number)} the correct phone number? Reply YES to save or NO to change it.`
      }
    } else if (missingEmail) {
      const em = extractEmailFromText(customerText)
      if (em && !parsed) {
        const taken = await findEmailTakenByOther(em, customer._id)
        if (taken) {
          confirmReply =
            'That email is already associated with another customer in our system. Please send a different email address.'
        } else {
          setDraft(customer, { field: 'email', value: em })
          confirmReply = `Please confirm: is ${em} the correct email? Reply YES to save or NO to change it.`
        }
      }
    }
  }

  if (customer.isModified() || customer.messengerContactDraft) {
    await customer.save()
  }

  const refreshed = await Customer.findById(customerId).lean()
  return { customer: refreshed, confirmReply }
}

module.exports = {
  formatPhoneForConfirm,
  parseInternationalPhone,
  handlePendingConfirmation,
  applyMessengerContactFromTurn,
  hasPendingDraft: (customer) => Boolean(customer?.messengerContactDraft?.field),
}