const mongoose = require('mongoose')

const DELIVERY_STAFF_CONTACT_ROLES = ['project_manager', 'installer']

const DeliveryStaffContactDirectorySchema = new mongoose.Schema(
  {
    role: { type: String, enum: DELIVERY_STAFF_CONTACT_ROLES, required: true, index: true },
    name: { type: String, default: '', trim: true },
    phone: { type: String, default: '', trim: true, index: true },
    email: { type: String, default: '', trim: true, lowercase: true, index: true },
    lastUsedAt: { type: Date, default: Date.now },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
)

DeliveryStaffContactDirectorySchema.index(
  { role: 1, email: 1 },
  { unique: true, partialFilterExpression: { email: { $type: 'string', $ne: '' } } }
)

module.exports = mongoose.model('DeliveryStaffContactDirectory', DeliveryStaffContactDirectorySchema)
module.exports.DELIVERY_STAFF_CONTACT_ROLES = DELIVERY_STAFF_CONTACT_ROLES