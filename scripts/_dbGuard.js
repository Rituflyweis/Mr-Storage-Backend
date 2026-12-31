/**
 * Safety for one-off data scripts: always show which database they hit, and refuse --apply
 * unless --db=<name> matches the connected database (MONGO_URI in .env may point elsewhere,
 * e.g. dev2 instead of development).
 */
const mongoose = require('mongoose')

const arg = (name) => (process.argv.find((a) => a.startsWith(`--${name}=`)) || '').split('=').slice(1).join('=')

const connectWithGuard = async () => {
  const apply = process.argv.includes('--apply')
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set')
  await mongoose.connect(process.env.MONGO_URI)
  const dbName = mongoose.connection.db.databaseName
  const host = mongoose.connection.host
  console.log(`Database: ${dbName} @ ${host}  (${apply ? 'APPLY' : 'dry run'})`)
  if (apply) {
    const expected = arg('db')
    if (!expected) {
      await mongoose.disconnect()
      throw new Error(`Refusing to write: add --db=${dbName} to confirm this is the database you mean.`)
    }
    if (expected !== dbName) {
      await mongoose.disconnect()
      throw new Error(`Refusing to write: connected to "${dbName}" but --db=${expected}. Fix MONGO_URI or --db.`)
    }
  }
  return { apply, dbName }
}

module.exports = { connectWithGuard, arg }
