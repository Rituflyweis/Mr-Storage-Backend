const { body } = require('express-validator')
const { LEAD_SOURCES } = require('../config/constants')
const { normalizeBusinessUnit } = require('./businessUnit')

const businessUnitBodyValidator = () =>
  body('businessUnit')
    .optional({ nullable: true })
    .custom((value) => {
      const { error } = normalizeBusinessUnit(value)
      if (error) throw new Error(error)
      return true
    })

/** Shared project fields — no `source` (create project flows). */
const projectFieldValidators = [
  body('projectName').notEmpty().trim(),
  businessUnitBodyValidator(),
  body('buildingType').notEmpty().trim(),
  body('location').optional({ values: 'falsy' }).trim(),
  body('city').optional({ values: 'falsy' }).trim(),
  body('state').optional({ values: 'falsy' }).trim(),
  body('pincode').optional({ values: 'falsy' }).trim(),
  body('quoteValue').optional().isNumeric(),
  body('roofStyle').optional().trim(),
  body('roofPitch').optional().trim(),
  body('width').optional().isNumeric(),
  body('length').optional().isNumeric(),
  body('height').optional().isNumeric(),
  body('doors').optional().isNumeric(),
  body('windows').optional().isNumeric(),
  body('insulation').optional().isNumeric(),
  body('door').optional().isNumeric(),
  body('window').optional().isNumeric(),
  body('email').optional({ values: 'falsy' }).isEmail().withMessage('email must be a valid email'),
  body('phone').optional({ values: 'falsy' }).trim(),
  body('countryCode').optional({ values: 'falsy' }).trim(),
]

/** Lead section — same project fields + optional `source`. */
const leadCreateFieldValidators = [
  ...projectFieldValidators,
  body('source').optional().isIn(LEAD_SOURCES),
]

/** PUT /leads/:leadId — partial update (admin + sales). */
const leadEditFieldValidators = [
  body('projectName').optional().trim(),
  businessUnitBodyValidator(),
  body('buildingType').optional().trim(),
  body('location').optional().trim(),
  body('source').optional().isIn(LEAD_SOURCES),
  body('quoteValue').optional({ nullable: true }).isNumeric(),
  body('roofStyle').optional().trim(),
  body('roofPitch').optional().trim(),
  body('width').optional({ nullable: true }).isNumeric(),
  body('length').optional({ nullable: true }).isNumeric(),
  body('height').optional({ nullable: true }).isNumeric(),
  body('doors').optional({ nullable: true }).isNumeric(),
  body('windows').optional({ nullable: true }).isNumeric(),
  body('insulation').optional({ nullable: true }).isNumeric(),
  body('door').optional({ nullable: true }).isNumeric(),
  body('window').optional({ nullable: true }).isNumeric(),
  body('numberOfBuildings').optional({ nullable: true }).isInt({ min: 1 }),
  body('lifecycleStatus').optional().trim(),
  body('notes').optional().trim(),
  body('firstName').optional().notEmpty().trim(),
  body('lastName').optional().trim(),
  body('email').optional({ values: 'falsy' }).isEmail().withMessage('email must be a valid email'),
  body('phone').optional({ values: 'falsy' }).trim(),
  body('countryCode').optional({ values: 'falsy' }).trim(),
]

module.exports = {
  businessUnitBodyValidator,
  projectFieldValidators,
  leadCreateFieldValidators,
  leadEditFieldValidators,
}
