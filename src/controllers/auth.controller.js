const bcrypt = require('bcryptjs')
const jwt = require('jsonwebtoken')
const User = require('../models/User')
const { loadCustomRole } = require('../utils/customRolePermissions.util')
const env = require('../config/env')
const { success, unauthorized, badRequest } = require('../utils/apiResponse')
const asyncHandler = require('../utils/asyncHandler')
const { ACCOUNT_DEACTIVATED_MESSAGE } = require('../utils/staffSession')
const { sendOtp } = require('../services/email/mailer')
const auditService = require('../services/audit.service')
const { AUDIT_ACTIONS } = require('../config/constants')
const { clientIp, buildRequestAuditMeta } = require('../utils/auditContext.util')

const OTP_EXPIRY_MINUTES = 10
const DEACTIVATED_ACCOUNT_MESSAGE = ACCOUNT_DEACTIVATED_MESSAGE

const normalizeEmail = (email) => String(email || '').toLowerCase().trim()

const normalizeOptionalRole = (role) => {
  const normalized = String(role ?? '').trim().toLowerCase()
  return normalized || null
}

const buildStaffUserQuery = (email, role) => {
  const query = { email: normalizeEmail(email) }
  const normalizedRole = normalizeOptionalRole(role)
  if (normalizedRole) query.role = normalizedRole
  return query
}

const ROLE_EMAIL_MISMATCH_MESSAGE = 'Role and email do not match'

/** When `role` is sent, reject if email exists under a different staff role. */
const resolveStaffUserForPasswordReset = async (email, role) => {
  const normalizedEmail = normalizeEmail(email)
  const normalizedRole = normalizeOptionalRole(role)

  if (normalizedRole) {
    const userByEmail = await User.findOne({ email: normalizedEmail })
    if (userByEmail && userByEmail.role !== normalizedRole) {
      return { mismatch: true, user: null }
    }
  }

  const user = await User.findOne(buildStaffUserQuery(email, role))
  return { mismatch: false, user }
}

const signAccess = (user) =>
  jwt.sign(
    {
      _id: user._id,
      email: user.email,
      role: user.role,
      name: user.name,
      isMainAdmin: user.role === 'admin' ? Boolean(user.isMainAdmin) : false,
    },
    env.JWT_ACCESS_SECRET,
    {
      expiresIn: env.JWT_ACCESS_EXPIRES_IN,
    }
  )

const signRefresh = (user) =>
  jwt.sign({ _id: user._id }, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_EXPIRES_IN,
  })

exports.login = asyncHandler(async (req, res) => {
  const { email, password } = req.body

  const normalizedEmail = email.toLowerCase().trim()
  const user = await User.findOne({ email: normalizedEmail }).select('+password')
  if (!user) {
    await auditService.log({
      type: 'auth',
      action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
      actorType: 'anonymous',
      panel: normalizeOptionalRole(req.body.role) || null,
      metadata: buildRequestAuditMeta(req, { email: normalizedEmail, reason: 'user_not_found' }),
    })
    return unauthorized(res, 'Invalid credentials')
  }
  if (!user.isActive) {
    await auditService.log({
      type: 'auth',
      action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
      actorType: 'staff',
      actorId: user._id,
      performedBy: user._id,
      panel: user.role,
      metadata: buildRequestAuditMeta(req, { email: normalizedEmail, reason: 'inactive' }),
    })
    return unauthorized(res, DEACTIVATED_ACCOUNT_MESSAGE)
  }

  const match = await bcrypt.compare(password, user.password)
  if (!match) {
    await auditService.log({
      type: 'auth',
      action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
      actorType: 'staff',
      actorId: user._id,
      performedBy: user._id,
      panel: user.role,
      metadata: buildRequestAuditMeta(req, { email: normalizedEmail, reason: 'bad_password' }),
    })
    return unauthorized(res, 'Invalid credentials')
  }

  const accessToken = signAccess(user)
  const refreshToken = signRefresh(user)

  req.auditLogged = true
  await auditService.log({
    type: 'auth',
    action: AUDIT_ACTIONS.AUTH_LOGIN_SUCCESS,
    performedBy: user._id,
    actorType: 'staff',
    actorId: user._id,
    panel: user.role,
    httpMethod: req.method,
    path: req.originalUrl?.split('?')[0],
    metadata: buildRequestAuditMeta(req, { email: user.email, role: user.role }),
  })

  const customRole = user.role !== 'admin' && user.roleRef ? await loadCustomRole(user.roleRef) : null
  return success(res, {
    accessToken,
    refreshToken,
    role: user.role,
    user: {
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      isMainAdmin: user.role === 'admin' ? Boolean(user.isMainAdmin) : false,
      // Custom role (if any) so the panel can hide menus the role doesn't allow.
      customRole: customRole ? { _id: String(customRole._id), name: customRole.name } : null,
      permissions: customRole ? customRole.permissions : null,
    },
  })
})

// Current user + custom role permissions. The panels call this on app load and after a
// 403, so menus follow role changes without a new login.
exports.me = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id).select('_id name email role isMainAdmin roleRef isActive').lean()
  if (!user || !user.isActive) return res.status(401).json({ success: false, message: 'Account not active' })
  const customRole = user.role !== 'admin' && user.roleRef ? await loadCustomRole(user.roleRef) : null
  return success(res, {
    user: {
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      isMainAdmin: user.role === 'admin' ? Boolean(user.isMainAdmin) : false,
      customRole: customRole ? { _id: String(customRole._id), name: customRole.name } : null,
      permissions: customRole ? customRole.permissions : null,
    },
  })
})

exports.refresh = asyncHandler(async (req, res) => {
  const { refreshToken } = req.body
  if (!refreshToken) return badRequest(res, 'Refresh token required')

  try {
    const decoded = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET)
    const user = await User.findById(decoded._id)
    if (!user || !user.isActive) return unauthorized(res, 'User not found or inactive')

    const accessToken = signAccess(user)
    return success(res, {
      accessToken,
      role: user.role,
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        isMainAdmin: user.role === 'admin' ? Boolean(user.isMainAdmin) : false,
      },
    })
  } catch {
    return unauthorized(res, 'Invalid or expired refresh token')
  }
})

exports.logout = asyncHandler(async (req, res) => {
  if (req.user?._id) {
    req.auditLogged = true
    await auditService.logFromRequest(req, {
      type: 'auth',
      action: AUDIT_ACTIONS.AUTH_LOGOUT,
      performedBy: req.user._id,
      actorType: 'staff',
      actorId: req.user._id,
      panel: req.user.role,
    })
  }
  return success(res, {}, 'Logged out successfully')
})

exports.forgotPassword = asyncHandler(async (req, res) => {
  const { email, role } = req.body
  const { mismatch, user } = await resolveStaffUserForPasswordReset(email, role)
  if (mismatch) return badRequest(res, ROLE_EMAIL_MISMATCH_MESSAGE)

  // Unknown email or inactive — generic success (no OTP)
  if (!user || !user.isActive) return success(res, {}, 'If that email exists, an OTP has been sent')

  const otp = String(Math.floor(100000 + Math.random() * 900000))
  const hashedOtp = await bcrypt.hash(otp, 10)

  user.resetOtp = hashedOtp
  user.resetOtpExpiry = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000)
  user.resetOtpVerified = false
  await user.save()

  let otpDelivery = { sent: true, warning: null }
  try {
    await sendOtp({ toEmail: user.email, name: user.name, otp, expiresInMinutes: OTP_EXPIRY_MINUTES })
  } catch (err) {
    otpDelivery = { sent: false, warning: err.message || 'otp_send_failed' }
    console.error('[Auth forgotPassword] OTP send failed:', otpDelivery.warning)
  }

  return success(
    res,
    otpDelivery,
    otpDelivery.sent
      ? 'If that email exists, an OTP has been sent'
      : 'If that email exists, OTP delivery is delayed. Please try again shortly'
  )
})

exports.verifyOtp = asyncHandler(async (req, res) => {
  const { email, otp, role } = req.body
  const { mismatch, user } = await resolveStaffUserForPasswordReset(email, role)
  if (mismatch) return badRequest(res, ROLE_EMAIL_MISMATCH_MESSAGE)

  if (!user || !user.resetOtp || !user.resetOtpExpiry)
    return badRequest(res, 'Invalid or expired OTP')

  if (!user.isActive) return unauthorized(res, DEACTIVATED_ACCOUNT_MESSAGE)

  if (new Date() > user.resetOtpExpiry)
    return badRequest(res, 'OTP has expired. Please request a new one')

  const isMaster = env.MASTER_OTP && otp === env.MASTER_OTP
  if (!isMaster) {
    const match = await bcrypt.compare(otp, user.resetOtp)
    if (!match) return badRequest(res, 'Invalid OTP')
  }

  user.resetOtp = null
  user.resetOtpExpiry = null
  user.resetOtpVerified = true
  await user.save()

  const resetToken = jwt.sign(
    { _id: user._id, purpose: 'password-reset' },
    env.JWT_RESET_SECRET,
    { expiresIn: '5m' }
  )

  return success(res, { resetToken }, 'OTP verified successfully')
})

exports.resetPassword = asyncHandler(async (req, res) => {
  const { resetToken, newPassword } = req.body

  let decoded
  try {
    decoded = jwt.verify(resetToken, env.JWT_RESET_SECRET)
  } catch {
    return badRequest(res, 'Invalid or expired reset token')
  }

  if (decoded.purpose !== 'password-reset') return badRequest(res, 'Invalid reset token')

  const user = await User.findById(decoded._id).select('+password')
  if (!user || !user.resetOtpVerified) return badRequest(res, 'OTP not verified. Please start over')
  if (!user.isActive) return unauthorized(res, DEACTIVATED_ACCOUNT_MESSAGE)

  user.password = await bcrypt.hash(newPassword, 12)
  user.passwordChangedAt = new Date()
  user.resetOtp = null
  user.resetOtpExpiry = null
  user.resetOtpVerified = false
  await user.save()

  return success(res, {}, 'Password reset successfully')
})

exports.changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body

  const user = await User.findById(req.user._id).select('+password')
  if (!user) return unauthorized(res)
  if (!user.isActive) return unauthorized(res, DEACTIVATED_ACCOUNT_MESSAGE)

  const match = await bcrypt.compare(currentPassword, user.password)
  if (!match) return badRequest(res, 'Current password is incorrect')

  user.password = await bcrypt.hash(newPassword, 12)
  user.passwordChangedAt = new Date()
  await user.save()

  req.auditLogged = true
  await auditService.logFromRequest(req, {
    type: 'auth',
    action: AUDIT_ACTIONS.AUTH_PASSWORD_CHANGED,
    metadata: { source: 'auth.change_password' },
  })

  return success(res, {}, 'Password updated successfully')
})
