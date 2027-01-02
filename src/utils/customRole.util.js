const mongoose = require('mongoose')
const Role = require('../models/Role')

const PANEL_ROLES = ['sales', 'construction', 'plant', 'account']
const CUSTOM_PREFIX = 'custom:'

// Older roles were saved before `baseRole` existed; infer the panel from the role text.
const inferBaseRole = (role) => {
  if (role?.baseRole && PANEL_ROLES.includes(role.baseRole)) return role.baseRole
  const text = `${role?.name || ''} ${role?.description || ''}`.toLowerCase()
  if (/construct/.test(text)) return 'construction'
  if (/plant|shipping|production/.test(text)) return 'plant'
  if (/account|finance|billing/.test(text)) return 'account'
  return 'sales'
}

/**
 * Suggested login panel for a custom role from its permission toggles, so the role
 * editor can pre-select the panel (the admin can still change it).
 */
const suggestBaseRoleFromPermissions = (permissions = {}) => {
  const can = (area) => Boolean(permissions?.[area]?.view)
  if (can('construction') && !can('leads')) return 'construction'
  if (can('plant') && !can('leads')) return 'plant'
  if ((can('financials') || can('invoices')) && !can('leads') && !can('plant') && !can('construction')) return 'account'
  if (can('leads') || can('customers')) return 'sales'
  if (can('construction')) return 'construction'
  if (can('plant')) return 'plant'
  return 'sales'
}

/**
 * Resolve the role sent by the employee form. Accepts:
 *   role: 'sales' | 'plant' | ...          → panel role, clears roleRef
 *   role: 'custom:<roleId>'                → custom role
 *   roleRef: '<roleId>' (+ optional role)  → custom role
 * Returns { role, roleRef } or { error }.
 */
const resolveEmployeeRole = async ({ role, roleRef }) => {
  let refId = roleRef || null
  const raw = role !== undefined && role !== null ? String(role).trim() : undefined
  if (raw && raw.toLowerCase().startsWith(CUSTOM_PREFIX)) refId = raw.slice(CUSTOM_PREFIX.length)

  if (refId) {
    if (!mongoose.Types.ObjectId.isValid(refId)) return { error: 'Invalid custom role' }
    const doc = await Role.findById(refId).lean()
    if (!doc) return { error: 'Custom role not found' }
    return { role: inferBaseRole(doc), roleRef: doc._id, roleDoc: doc }
  }
  if (raw === undefined) return {}
  const panel = raw.toLowerCase()
  if (panel !== 'admin' && !PANEL_ROLES.includes(panel)) {
    // Allow the custom role's name to be sent directly (e.g. "Eric Sales").
    const byName = await Role.findOne({ name: raw }).lean()
    if (byName) return { role: inferBaseRole(byName), roleRef: byName._id, roleDoc: byName }
    return { error: `Unknown role "${raw}"` }
  }
  return { role: panel, roleRef: null }
}

// Decorate lean user rows with the custom role's display fields.
const attachRoleDisplay = async (users) => {
  const ids = [...new Set(users.map((u) => u.roleRef && String(u.roleRef)).filter(Boolean))]
  const roles = ids.length ? await Role.find({ _id: { $in: ids } }).select('name color baseRole description').lean() : []
  const byId = new Map(roles.map((r) => [String(r._id), r]))
  return users.map((u) => {
    const r = u.roleRef ? byId.get(String(u.roleRef)) : null
    return {
      ...u,
      roleRef: r ? String(r._id) : null,
      customRole: r ? { _id: String(r._id), name: r.name, color: r.color, baseRole: inferBaseRole(r) } : null,
      roleName: r ? r.name : u.role,
      roleValue: r ? `${CUSTOM_PREFIX}${r._id}` : u.role,
    }
  })
}

module.exports = {
  suggestBaseRoleFromPermissions, PANEL_ROLES, CUSTOM_PREFIX, inferBaseRole, resolveEmployeeRole, attachRoleDisplay }
