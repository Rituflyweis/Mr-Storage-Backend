const { randomUUID } = require('crypto')
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3')
const env = require('../../config/env')

const DEFAULT_MIME = 'application/octet-stream'

const isS3Configured = () =>
  Boolean(env.AWS_S3_BUCKET && env.AWS_REGION && env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY)

const s3 = isS3Configured()
  ? new S3Client({
      region: env.AWS_REGION,
      credentials: {
        accessKeyId: env.AWS_ACCESS_KEY_ID,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      },
    })
  : null

const graphUrl = (path) =>
  `https://graph.facebook.com/${env.FACEBOOK_GRAPH_VERSION || 'v21.0'}${path}`

const normalizeMessengerAttachmentType = (type) => {
  const t = String(type || '').toLowerCase()
  if (['image', 'video', 'audio', 'file', 'fallback'].includes(t)) return t === 'fallback' ? 'file' : t
  return 'file'
}

const resolveAttachmentFetchUrl = (attachment) => {
  const payload = attachment?.payload || {}
  if (payload.url) return String(payload.url)
  const attachmentId = payload.attachment_id || attachment?.attachment_id
  if (!attachmentId || !env.FACEBOOK_PAGE_ACCESS_TOKEN) return ''
  return graphUrl(`/${attachmentId}`)
}

const buildAuthedMediaUrl = (url) => {
  const raw = String(url || '').trim()
  if (!raw || !env.FACEBOOK_PAGE_ACCESS_TOKEN) return raw
  if (raw.includes('access_token=')) return raw
  const sep = raw.includes('?') ? '&' : '?'
  return `${raw}${sep}access_token=${encodeURIComponent(env.FACEBOOK_PAGE_ACCESS_TOKEN)}`
}

const extensionFor = (type, mimeType) => {
  const mime = String(mimeType || '').toLowerCase()
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg'
  if (mime.includes('png')) return 'png'
  if (mime.includes('gif')) return 'gif'
  if (mime.includes('webp')) return 'webp'
  if (mime.includes('pdf')) return 'pdf'
  if (mime.includes('mp4')) return 'mp4'
  if (type === 'image') return 'jpg'
  if (type === 'video') return 'mp4'
  return 'bin'
}

const mirrorMessengerAttachmentToS3 = async ({ buffer, mimeType, type, attachmentId }) => {
  if (!s3 || !buffer?.length) return null
  const ext = extensionFor(type, mimeType)
  const key = `messenger/${Date.now()}-${attachmentId || randomUUID()}.${ext}`
  await s3.send(
    new PutObjectCommand({
      Bucket: env.AWS_S3_BUCKET,
      Key: key,
      Body: buffer,
      ContentType: mimeType || DEFAULT_MIME,
    }),
  )
  return `https://${env.AWS_S3_BUCKET}.s3.${env.AWS_REGION}.amazonaws.com/${key}`
}

const fetchAttachmentBinary = async (fetchUrl) => {
  const response = await fetch(buildAuthedMediaUrl(fetchUrl), {
    headers: env.FACEBOOK_PAGE_ACCESS_TOKEN
      ? { Authorization: `Bearer ${env.FACEBOOK_PAGE_ACCESS_TOKEN}` }
      : {},
  })
  if (!response.ok) {
    throw new Error(`Messenger attachment fetch failed (${response.status})`)
  }
  const mimeType = response.headers.get('content-type') || DEFAULT_MIME
  const buffer = Buffer.from(await response.arrayBuffer())
  return { buffer, mimeType }
}

/**
 * Parse webhook attachments into persisted rows (mirrors to S3 when configured).
 */
const ingestMessengerAttachments = async (rawAttachments = []) => {
  if (!Array.isArray(rawAttachments) || !rawAttachments.length) return []

  const out = []
  for (const raw of rawAttachments) {
    const type = normalizeMessengerAttachmentType(raw?.type)
    const fetchUrl = resolveAttachmentFetchUrl(raw)
    if (!fetchUrl) continue

    const title = String(raw?.title || raw?.payload?.title || '').trim()
    let url = fetchUrl
    let mimeType = ''

    try {
      const { buffer, mimeType: fetchedMime } = await fetchAttachmentBinary(fetchUrl)
      mimeType = fetchedMime
      const mirrored = await mirrorMessengerAttachmentToS3({
        buffer,
        mimeType,
        type,
        attachmentId: raw?.payload?.attachment_id,
      })
      if (mirrored) url = mirrored
      else if (type === 'image' || type === 'video' || type === 'audio' || type === 'file') {
        url = buildAuthedMediaUrl(fetchUrl)
      }
    } catch (err) {
      console.warn('[Messenger] attachment mirror:', err.message)
      url = buildAuthedMediaUrl(fetchUrl)
    }

    out.push({
      type,
      url,
      title,
      mimeType: mimeType || DEFAULT_MIME,
    })
  }

  return out
}

module.exports = {
  ingestMessengerAttachments,
  normalizeMessengerAttachmentType,
}