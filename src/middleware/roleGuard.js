const { forbidden } = require('../utils/apiResponse')
const { customRoleDenial } = require('../utils/customRolePermissions.util')

// Usage: roleGuard(['admin'])  or  roleGuard(['admin', 'sales'])
const roleGuard = (allowedRoles = []) => (req, res, next) => {
  if (!req.user) return forbidden(res)
  if (!allowedRoles.includes(req.user.role)) {
    return forbidden(res, `Access denied. Requires role: ${allowedRoles.join(' or ')}`)
  }
  // Employees with a custom role are also limited to what that role allows.
  const denial = customRoleDenial(req.user, req.method, req.originalUrl)
  if (denial) return forbidden(res, denial)
  next()
}

module.exports = roleGuard
