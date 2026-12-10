const { body } = require('express-validator')

const deliveryStaffFieldsValidators = [
  body('projectManager').optional().isObject(),
  body('projectManager.directoryContactId').optional({ nullable: true }).isMongoId(),
  body('projectManager.name').optional().isString().trim(),
  body('projectManager.phone').optional().isString().trim(),
  body('projectManager.email').optional().isString().trim(),
  body('installer').optional().isObject(),
  body('installer.directoryContactId').optional({ nullable: true }).isMongoId(),
  body('installer.name').optional().isString().trim(),
  body('installer.phone').optional().isString().trim(),
  body('installer.email').optional().isString().trim(),
  body('staffReminder').optional().isObject(),
  body('staffReminder.enabled').optional().isBoolean(),
  body('staffReminder.daysBeforeStart').optional().isInt({ min: 1, max: 60 }),
  body('staffReminder.dailyUntilDelivery').optional().isBoolean(),
  body('staffReminder.reminderDayOffsets').optional().isArray(),
  body('staffReminder.reminderDayOffsets.*').optional().isInt({ min: 0, max: 60 }),
  body('staffReminder.channels').optional().isObject(),
  body('staffReminder.channels.email').optional().isBoolean(),
  body('staffReminder.channels.sms').optional().isBoolean(),
]

module.exports = { deliveryStaffFieldsValidators }