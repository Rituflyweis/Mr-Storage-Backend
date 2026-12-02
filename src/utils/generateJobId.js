const { allocateSequentialId } = require('./allocateSequentialId')
const { isValidTimeZone } = require('./timezoneDate')
const { PROJECT_ID_TIMEZONE } = require('../config/env')

const PROJECT_ID_SEQUENCE_PAD = 3
const PROJECT_ID_FALLBACK_TIMEZONE = 'America/New_York'

/** Legacy: YYYY + at least 3-digit sequence, e.g. 2026001, 20261165 */
const YEAR_JOB_ID_REGEX = /^(\d{4})(\d{3,})$/

/** Current: YYYYMMDD + at least 3-digit sequence (resets daily), e.g. 20261202001 */
const DATE_JOB_ID_REGEX = /^(\d{4})(\d{2})(\d{2})(\d{3,})$/

const resolveProjectIdTimeZone = () =>
  isValidTimeZone(PROJECT_ID_TIMEZONE) ? PROJECT_ID_TIMEZONE : PROJECT_ID_FALLBACK_TIMEZONE

const datePartsInTimeZone = (date = new Date(), timeZone = resolveProjectIdTimeZone()) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const pick = (type) => parts.find((p) => p.type === type)?.value || ''
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
  }
}

/** Calendar year of `date` in the business timezone (not the server's own clock zone). */
const getProjectIdYear = (date = new Date(), timeZone = resolveProjectIdTimeZone()) =>
  Number(datePartsInTimeZone(date, timeZone).year)

/** YYYYMMDD prefix in business timezone — client project id uses YYYY/MM/DD + daily sequence. */
const getProjectIdDatePrefix = (date = new Date(), timeZone = resolveProjectIdTimeZone()) => {
  const { year, month, day } = datePartsInTimeZone(date, timeZone)
  return `${year}${month}${day}`
}

const isValidCalendarDateParts = (year, month, day) => {
  const y = Number(year)
  const m = Number(month)
  const d = Number(day)
  if (!Number.isFinite(y) || y < 2000 || y > 2100) return false
  if (!Number.isFinite(m) || m < 1 || m > 12) return false
  if (!Number.isFinite(d) || d < 1 || d > 31) return false
  const probe = new Date(Date.UTC(y, m - 1, d))
  return (
    probe.getUTCFullYear() === y &&
    probe.getUTCMonth() === m - 1 &&
    probe.getUTCDate() === d
  )
}

/** Year-based project id (legacy migration helper): YYYY + sequence */
const formatYearJobId = (year, n) => `${year}${String(n).padStart(PROJECT_ID_SEQUENCE_PAD, '0')}`

/** Date-based project id: YYYYMMDD + daily sequence (display as YYYY/MM/DD + seq on FE). */
const formatDateJobId = (datePrefix, n) =>
  `${datePrefix}${String(n).padStart(PROJECT_ID_SEQUENCE_PAD, '0')}`

const isDateFormatJobId = (value) => {
  const s = String(value || '').trim()
  const match = s.match(DATE_JOB_ID_REGEX)
  if (!match) return false
  const [, year, month, day] = match
  return isValidCalendarDateParts(year, month, day)
}

const isYearFormatJobId = (value) => {
  const s = String(value || '').trim()
  if (!s) return false
  if (isDateFormatJobId(s)) return true
  if (!YEAR_JOB_ID_REGEX.test(s)) return false
  const year = Number(s.slice(0, 4))
  return year >= 2000 && year <= 2100
}

/** Display in admin/sales UIs: `20261202001` → `2026/12/02-001`; legacy ids unchanged. */
const formatJobIdForDisplay = (jobId) => {
  const s = String(jobId || '').trim()
  if (!s || !isDateFormatJobId(s)) return s
  const match = s.match(DATE_JOB_ID_REGEX)
  if (!match) return s
  const [, year, month, day, seq] = match
  return `${year}/${month}/${day}-${seq}`
}

/** Map UI/search input back to compact DB `jobId` when slashes/dash format is used. */
const compactJobIdFromDisplay = (value) => {
  const s = String(value || '').trim()
  if (!s) return s
  const slash = s.match(/^(\d{4})\/(\d{2})\/(\d{2})-(\d+)$/)
  if (slash) return `${slash[1]}${slash[2]}${slash[3]}${slash[4]}`
  return s
}

const generateJobId = async (date = new Date()) => {
  const Lead = require('../models/Lead')
  const datePrefix = getProjectIdDatePrefix(date)
  const dayPattern = new RegExp(`^${datePrefix}(\\d{${PROJECT_ID_SEQUENCE_PAD},})$`)
  return allocateSequentialId({
    model: Lead,
    field: 'jobId',
    parsePattern: dayPattern,
    format: (n) => formatDateJobId(datePrefix, n),
    filter: { jobId: { $regex: dayPattern } },
    includeDeleted: true,
  })
}

module.exports = generateJobId
module.exports.formatYearJobId = formatYearJobId
module.exports.formatDateJobId = formatDateJobId
module.exports.getProjectIdYear = getProjectIdYear
module.exports.getProjectIdDatePrefix = getProjectIdDatePrefix
module.exports.isYearFormatJobId = isYearFormatJobId
module.exports.isDateFormatJobId = isDateFormatJobId
module.exports.YEAR_JOB_ID_REGEX = YEAR_JOB_ID_REGEX
module.exports.DATE_JOB_ID_REGEX = DATE_JOB_ID_REGEX
module.exports.formatJobIdForDisplay = formatJobIdForDisplay
module.exports.compactJobIdFromDisplay = compactJobIdFromDisplay