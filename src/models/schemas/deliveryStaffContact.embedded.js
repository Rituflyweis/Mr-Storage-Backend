const mongoose = require('mongoose')

/** Snapshot on a delivery; optional link to DeliveryStaffContactDirectory. */
const DeliveryStaffContactEmbeddedSchema = new mongoose.Schema(
  {
    directoryContactId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'DeliveryStaffContactDirectory',
      default: null,
    },
    name: { type: String, default: '', trim: true },
    phone: { type: String, default: '', trim: true },
    email: { type: String, default: '', trim: true, lowercase: true },
  },
  { _id: false }
)

module.exports = { DeliveryStaffContactEmbeddedSchema }