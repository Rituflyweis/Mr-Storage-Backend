const Customer = require('../../models/Customer')
const { applyCustomerContactUpdate } = require('../../utils/customerContactUpdate')
const {
  buildContactPatchFromTurn,
  looksLikeEmail,
  extractEmailFromText,
  extractPhoneFromText,
  looksLikePhoneAttempt,
} = require('../../utils/inboundContact.util')
const { digitsOnly } = require('../../utils/normalizePhone')

const AFFIRMATIVE = /^(yes|yep|yeah|y|correct|confirm|confirmed|ok|okay|that's right|thats right|sure)\b/i
const NEGATIVE = /^(no|nope|nah|n|wrong|incorrect|change|different)\b/i

const isAffirmativeOnly = (text) => {
  const t = String(text || '').trim()
  if (!t || !AFFIRMATIVE.test(t)) return false
  return !extractEmailFromText(t) && !extractPhoneFromText(t)
}

const INVALID_PHONE_REPLY =
  "That doesn't look like a valid phone number. Please send your 10-digit US number (for example 8315551234)."

const formatPhoneForConfirm = (countryCode, number) => {
  const cc = countryCode || '+1'
  const n = digitsOnly(number)
  if (cc === '+1' && n.length === 10) {
    return `${cc} (${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}`
  }
  return `${cc} ${n}`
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
  if (n.length !== 10) return null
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
      countryCode: '+1',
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

const saveUsPhone = async (customer, number) => {
  const n = digitsOnly(number)
  if (n.length !== 10) return { ok: false, userMessage: INVALID_PHONE_REPLY }
  const taken = await findPhoneTakenByOther(n, customer._id)
  if (taken) {
    return {
      ok: false,
      userMessage:
        'That phone number is already associated with another customer in our system. Please send a different number.',
    }
  }
  const applied = await applyCustomerContactUpdate(customer, { phone: n, countryCode: '+1' })
  if (applied.error) {
    return {
      ok: false,
      userMessage:
        'That phone number is already associated with another customer in our system. Please send a different number.',
    }
  }
  return { ok: true, label: formatPhoneForConfirm('+1', n) }
}

/**
 * YES/NO step before Sam — email only; phone saves on valid 10 digits without confirm.
 */
const handlePendingConfirmation = async (customer, text) => {
  const draft = customer.messengerContactDraft
  if (!draft?.field) return { handled: false }

  const t = String(text || '').trim()

  if (AFFIRMATIVE.test(t)) {
    const confirmedField = draft.field
    const result = await commitDraft(customer)
    if (!result.ok) {
      return { handled: true, reply: result.userMessage }
    }
    const refreshed = await Customer.findById(customer._id).lean()
    const saved =
      confirmedField === 'email'
        ? `Thanks — we've saved that email.`
        : `Thanks — we've saved your phone number.`
    return {
      handled: true,
      reply: saved,
      customer: refreshed,
      continueSam: confirmedField === 'email',
      draftField: confirmedField,
    }
  }

  if (NEGATIVE.test(t)) {
    clearDraft(customer)
    await customer.save()
    const ask =
      draft.field === 'email'
        ? 'No problem. Please send the correct email address.'
        : 'No problem. Please send your 10-digit US phone number.'
    return { handled: true, reply: ask, customer: customer.toObject() }
  }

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
    const parsed = extractPhoneFromText(t)
    if (parsed) {
      clearDraft(customer)
      const saved = await saveUsPhone(customer, parsed.number)
      await customer.save()
      if (!saved.ok) return { handled: true, reply: saved.userMessage }
      return {
        handled: true,
        reply: `Thanks — we've saved your phone number (${saved.label}).`,
        customer: await Customer.findById(customer._id).lean(),
      }
    }
    if (looksLikePhoneAttempt(t)) {
      return { handled: true, reply: INVALID_PHONE_REPLY }
    }
  }

  const label =
    draft.field === 'email'
      ? draft.value
      : formatPhoneForConfirm('+1', draft.value)
  const noun = draft.field === 'email' ? 'email' : 'phone number'
  return {
    handled: true,
    reply: `Please confirm: is ${label} the correct ${noun}? Reply YES to save or NO to change it.`,
  }
}

const maybeSavePhoneFromText = async (customer, customerText, missingPhone) => {
  if (!missingPhone) return null
  const parsed = extractPhoneFromText(customerText)
  if (parsed) {
    const saved = await saveUsPhone(customer, parsed.number)
    if (!saved.ok) return saved.userMessage
    return `Thanks — we've saved your phone number (${saved.label}).`
  }
  if (looksLikePhoneAttempt(customerText)) return INVALID_PHONE_REPLY
  return null
}

/**
 * After Sam turn: apply name immediately; stage email for YES confirm; save valid 10-digit phone immediately.
 */
const applyMessengerContactFromTurn = async (customerId, contactUpdate, customerText) => {
  const customer = await Customer.findById(customerId)
  if (!customer) return { customer: null, confirmReply: null }

  if (isAffirmativeOnly(customerText)) {
    return { customer: await Customer.findById(customerId).lean(), confirmReply: null }
  }

  const { namePatch, contactBody } = buildContactPatchFromTurn(customer, contactUpdate, customerText)

  if (namePatch.firstName) customer.firstName = namePatch.firstName
  if (namePatch.lastName) customer.lastName = namePatch.lastName

  let confirmReply = null
  const missingPhone = !String(customer.phone?.number || '').trim()
  const missingEmail = !String(customer.email || '').trim()

  const emailInMessage = extractEmailFromText(customerText)
  if (
    (contactBody.email && contactBody.email !== String(customer.email || '').toLowerCase())
    || (emailInMessage && missingEmail && !customer.messengerContactDraft?.field)
  ) {
    const emailToStage = contactBody.email || emailInMessage
    const taken = await findEmailTakenByOther(emailToStage, customer._id)
    if (taken) {
      confirmReply =
        'That email is already associated with another customer in our system. Please send a different email address.'
    } else {
      setDraft(customer, { field: 'email', value: emailToStage })
      confirmReply = `Please confirm: is ${emailToStage} the correct email? Reply YES to save or NO to change it.`
    }
  } else if (contactBody.phone && missingPhone && !emailInMessage) {
    const saved = await saveUsPhone(customer, contactBody.phone)
    confirmReply = saved.ok
      ? `Thanks — we've saved your phone number (${saved.label}).`
      : saved.userMessage
  } else if (!confirmReply && !customer.messengerContactDraft?.field && !emailInMessage) {
    const phoneReply = await maybeSavePhoneFromText(customer, customerText, missingPhone)
    if (phoneReply) confirmReply = phoneReply
    else if (missingEmail) {
      const em = extractEmailFromText(customerText)
      if (em && !extractPhoneFromText(customerText)) {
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
  handlePendingConfirmation,
  applyMessengerContactFromTurn,
  hasPendingDraft: (customer) => Boolean(customer?.messengerContactDraft?.field),
  isAffirmativeOnly,
}