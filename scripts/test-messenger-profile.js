#!/usr/bin/env node
/**
 * Test Meta Graph profile lookup for a Messenger PSID (and optional message mid).
 * Usage: node scripts/test-messenger-profile.js <PSID> [messageMid]
 */
require('dotenv').config()

const psid = process.argv[2]
const mid = process.argv[3] || ''

if (!psid) {
  console.error('Usage: node scripts/test-messenger-profile.js <PSID> [messageMid]')
  process.exit(1)
}

if (!process.env.FACEBOOK_PAGE_ACCESS_TOKEN) {
  console.error('FACEBOOK_PAGE_ACCESS_TOKEN is not set in .env')
  process.exit(1)
}

const messenger = require('../src/services/facebook/messenger.service')

const run = async () => {
  console.log('Graph version:', process.env.FACEBOOK_GRAPH_VERSION || 'v21.0')
  console.log('PSID:', psid)
  if (mid) console.log('Message mid:', mid)

  const byPsid = await messenger.fetchProfileByPsid(psid)
  console.log('\nPSID profile:', byPsid || '(no name — check App Review / Business Asset User Profile Access)')

  if (mid) {
    const { resolveMessengerSenderProfile } = messenger
    const combined = await resolveMessengerSenderProfile(psid, mid)
    console.log('\nCombined (PSID + message fallback):', combined || '(no name)')
  } else {
    console.log('\nTip: pass message mid as 2nd arg to try from.name on the message node.')
  }

  if (!byPsid) {
    console.log('\nSee docs/meta-messenger-user-profile-access.md for Meta Developer steps.')
  }
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})