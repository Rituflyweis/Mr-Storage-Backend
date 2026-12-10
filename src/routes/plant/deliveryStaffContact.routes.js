const router = require('express').Router()
const { body, query } = require('express-validator')
const ctrl = require('../../controllers/plant/deliveryStaffContact.controller')
const validate = require('../../middleware/validate')
const { DELIVERY_STAFF_CONTACT_ROLES } = require('../../models/DeliveryStaffContactDirectory')

router.get(
  '/',
  [
    query('role').optional().isString().trim(),
    query('search').optional().isString().trim(),
  ],
  validate,
  ctrl.listDeliveryStaffContacts
)

router.post(
  '/',
  [
    body('role').isString().trim().isIn(DELIVERY_STAFF_CONTACT_ROLES),
    body('name').optional().isString().trim(),
    body('phone').optional().isString().trim(),
    body('email').optional().isString().trim(),
  ],
  validate,
  ctrl.createDeliveryStaffContact
)

module.exports = router