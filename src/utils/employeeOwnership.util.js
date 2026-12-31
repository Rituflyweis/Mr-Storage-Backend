// Work that is owned by one employee and disappears from everyone's view if that
// employee leaves their panel (deleted, deactivated or moved to another role).
const Lead = require('../models/Lead')
const POOrder = require('../models/POOrder')

/**
 * Returns a message when the change would orphan work, otherwise null.
 * @param user  current user doc/lean ({ _id, role, isActive })
 * @param next  { role, isActive, deleting }
 */
const ownershipBlockReason = async (user, { role, isActive, deleting = false } = {}) => {
  const roleChanges = (from) => user.role === from && role !== undefined && role !== from
  // Admin still sees a deactivated rep's leads, so deactivating sales stays allowed.
  if (user.role === 'sales' && (deleting || roleChanges('sales'))) {
    const n = await Lead.countDocuments({ assignedSales: user._id, isTerminated: { $ne: true } })
    if (n > 0) return `${user.name || 'This employee'} has ${n} active assigned lead(s). Reassign them first.`
  }
  // Plant POs are only visible to the assigned plant user, so deactivating also blocks.
  if (user.role === 'plant' && (deleting || isActive === false || roleChanges('plant'))) {
    const n = await POOrder.countDocuments({ assignedTo: user._id })
    if (n > 0) return `${user.name || 'This plant user'} has ${n} assigned PO order(s). Reassign them to another plant user first.`
  }
  return null
}

module.exports = { ownershipBlockReason }
