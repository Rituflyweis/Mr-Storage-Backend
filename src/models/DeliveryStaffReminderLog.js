const mongoose = require('mongoose')

const DeliveryStaffReminderLogSchema = new mongoose.Schema(
  {
    deliveryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Delivery', required: true, index: true },
    recipientRole: { type: String, enum: ['project_manager', 'installer'], required: true },
    channel: { type: String, enum: ['sms', 'email'], required: true },
    /** Calendar date (YYYY-MM-DD in reminder TZ) this automated reminder was for. */
    reminderDateKey: { type: String, required: true, index: true },
    status: { type: String, enum: ['sent', 'failed', 'skipped'], default: 'sent' },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    error: { type: String, default: '' },
  },
  { timestamps: true }
)

DeliveryStaffReminderLogSchema.index(
  { deliveryId: 1, recipientRole: 1, channel: 1, reminderDateKey: 1 },
  { unique: true }
)

module.exports = mongoose.model('DeliveryStaffReminderLog', DeliveryStaffReminderLogSchema)