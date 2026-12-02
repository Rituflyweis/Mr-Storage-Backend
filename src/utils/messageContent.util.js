const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"')\]]+/gi

const extractLinksFromText = (text) => {
  const matches = String(text || '').match(URL_IN_TEXT_RE)
  if (!matches) return []
  return [...new Set(matches.map((u) => u.replace(/[.,;:!?)]+$/, '')))]
}

/**
 * API/socket shape: attachments from DB + clickable links parsed from text.
 */
const enrichMessageForClient = (message) => {
  if (!message || typeof message !== 'object') return message
  const attachments = Array.isArray(message.attachments)
    ? message.attachments.filter((a) => a && a.url)
    : []
  const links = extractLinksFromText(message.content)
  return { ...message, attachments, links }
}

/** Claude history: acknowledge attachments without claiming a failed transfer. */
const formatMessageForAiHistory = (message) => {
  const text = String(message?.content || '').trim()
  const attachments = Array.isArray(message?.attachments) ? message.attachments : []
  if (!attachments.length) return text

  const kinds = attachments.map((a) => {
    const type = String(a.type || 'file').toLowerCase()
    if (type === 'image') return 'image'
    if (type === 'video') return 'video'
    if (type === 'audio') return 'audio'
    return 'file'
  })
  const unique = [...new Set(kinds)]
  const note = `[Customer shared ${unique.join(' and ')} attachment(s); sales can view in chat.]`
  if (!text || text === '[Sent an attachment]') return note
  return `${text}\n${note}`
}

module.exports = {
  extractLinksFromText,
  enrichMessageForClient,
  formatMessageForAiHistory,
}