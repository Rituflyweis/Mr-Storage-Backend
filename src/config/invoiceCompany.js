const {
  INVOICE_COMPANY_NAME,
  INVOICE_COMPANY_ADDRESS,
  INVOICE_COMPANY_EMAIL,
  INVOICE_COMPANY_WEBSITE,
  INVOICE_LOGO_URL,
  INVOICE_BANK_NAME,
  INVOICE_BANK_ACCOUNT_NAME,
  INVOICE_BANK_ACCOUNT_NUMBER,
  INVOICE_BANK_ROUTING_NUMBER,
  INVOICE_BANK_SWIFT,
  INVOICE_BANK_IBAN,
  INVOICE_BANK_BRANCH_ADDRESS,
  INVOICE_BANK_PAYMENT_INSTRUCTIONS,
} = require('./env')

const DEFAULT_ADDRESS_LINES = [
  '1851 Madison Ave Suite 300',
  'Council Bluffs, IA',
  '51503',
  'United States',
]

const parseAddressLines = (raw) => {
  if (!raw || !String(raw).trim()) return DEFAULT_ADDRESS_LINES
  return String(raw)
    .split('|')
    .map((line) => line.trim())
    .filter(Boolean)
}

const INVOICE_BRANDS = ['SBD', 'SM']

const DEFAULT_SBD_LOGO_URL =
  'https://mr-storage-uploads-2026.s3.us-east-2.amazonaws.com/logos/steel-building-depot-blue-just-text.jpg'

const isPlaceholderLogoUrl = (url) => {
  const raw = String(url || '').trim()
  return !raw || /^https?:\/\/example\.com\//i.test(raw)
}

const resolveSbdLogoUrl = (url) =>
  isPlaceholderLogoUrl(url) ? DEFAULT_SBD_LOGO_URL : String(url).trim()

const normalizeInvoiceBrand = (value) => {
  const raw = String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '')
  if (raw === 'sm' || raw === 'storagematerials' || raw === 'storagematerial' || raw === 'storage') return 'SM'
  if (raw === 'sbd' || raw === 'steelbuildingdepot' || raw === 'steelbuilding' || raw === 'steel') return 'SBD'
  return null
}

/**
 * Company printed on an invoice. Steel Building Depot is the default (env-driven, as before);
 * Storage Materials uses the same address and bank details unless INVOICE_SM_* env vars say otherwise.
 */
const getInvoiceCompany = (brand) => {
  const key = normalizeInvoiceBrand(brand) || 'SBD'
  const sbd = {
    key: 'SBD',
    name: INVOICE_COMPANY_NAME || 'STEEL BUILDING DEPOT',
    addressLines: parseAddressLines(INVOICE_COMPANY_ADDRESS),
    email: INVOICE_COMPANY_EMAIL || 'info@steelbuildingdepot.com',
    website: INVOICE_COMPANY_WEBSITE || 'www.steelbuildingdepot.com',
    logoUrl: resolveSbdLogoUrl(INVOICE_LOGO_URL),
  }
  if (key === 'SBD') return sbd
  return {
    key: 'SM',
    name: process.env.INVOICE_SM_COMPANY_NAME || 'STORAGE MATERIALS',
    addressLines: process.env.INVOICE_SM_COMPANY_ADDRESS
      ? parseAddressLines(process.env.INVOICE_SM_COMPANY_ADDRESS)
      : sbd.addressLines,
    email: process.env.INVOICE_SM_COMPANY_EMAIL || 'travis@storagematerials.com',
    website: process.env.INVOICE_SM_COMPANY_WEBSITE || 'www.storagematerials.com',
    logoUrl: process.env.INVOICE_SM_LOGO_URL || '',
  }
}

const getDefaultBankDetails = () => ({
  bankName: INVOICE_BANK_NAME || '',
  accountName: INVOICE_BANK_ACCOUNT_NAME || '',
  accountNumber: INVOICE_BANK_ACCOUNT_NUMBER || '',
  routingNumber: INVOICE_BANK_ROUTING_NUMBER || '',
  swiftCode: INVOICE_BANK_SWIFT || '',
  iban: INVOICE_BANK_IBAN || '',
  branchAddress: INVOICE_BANK_BRANCH_ADDRESS || '',
  paymentInstructions: INVOICE_BANK_PAYMENT_INSTRUCTIONS || '',
})

module.exports = {
  INVOICE_BRANDS,
  normalizeInvoiceBrand,
  getInvoiceCompany,
  getDefaultBankDetails,
}
