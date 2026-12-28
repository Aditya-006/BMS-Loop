// Test harness: database selection plus local stand-ins for Clerk's Backend
// API, Cloudinary's API and the model provider.
//
// Database selection (first that applies):
//   MONGODB_URI_TEST=mongodb+srv://...   a real (test) MongoDB, e.g. an Atlas test cluster
//   mongodb-memory-server installed      a local MongoDB replica set (npm install provides it)
//   otherwise                            the in-memory repository (a warning is printed)
// Set TEST_DB=memory to force the in-memory repository, TEST_DB=mongo to require MongoDB.

import { createServer } from 'node:http'
import { generateKeyPairSync, createSign, randomUUID } from 'node:crypto'
import { createMemoryRepo } from './memoryRepo.js'
import { signatureFor } from '../../integrations/cloudinary.js'

export async function createTestDatabase() {
  if (process.env.TEST_DB !== 'memory') {
    try {
      let uri = process.env.MONGODB_URI_TEST
      let stop = async () => {}
      if (!uri) {
        const { MongoMemoryReplSet } = await import('mongodb-memory-server')
        const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
        uri = replSet.getUri()
        stop = () => replSet.stop()
      }
      const env = { MONGODB_URI: uri, MONGODB_DB: `bmsloop_test_${process.pid}_${Date.now()}`, MONGODB_SERVER_SELECTION_TIMEOUT_MS: '3000' }
      const { createMongoRepo } = await import('../../db/mongoRepo.js')
      const { connectMongo, disconnectMongo } = await import('../../db/connection.js')
      const { ALL_MODELS } = await import('../../db/models.js')
      const mongoose = (await import('mongoose')).default
      await connectMongo(env)
      for (const model of Object.values(ALL_MODELS)) { await model.createCollection().catch(() => {}); await model.createIndexes() }
      return {
        kind: 'mongodb', env, repo: createMongoRepo({ env }),
        reconnectTest: async () => { await disconnectMongo() },
        async cleanup() { await mongoose.connection.dropDatabase().catch(() => {}); await disconnectMongo(); await stop() },
      }
    } catch (error) {
      if (process.env.TEST_DB === 'mongo') throw error
      if (!globalThis.__warnedMemory) {
        globalThis.__warnedMemory = true
        console.warn(`\n⚠ MongoDB not available for tests (${error.code || error.message.split('\n')[0]}). Using the in-memory repository.\n  Run "npm install" (adds mongodb-memory-server) or set MONGODB_URI_TEST to test against MongoDB.\n`)
      }
    }
  }
  // When Mongoose is installed, every write the memory repository receives is
  // checked against the real schemas first, so schema mismatches still fail.
  let repo = createMemoryRepo()
  let schemaCheckedWrites = false
  try {
    const { schemaChecked } = await import('./schemaCheckedRepo.js')
    repo = schemaChecked(repo)
    schemaCheckedWrites = true
  } catch {}
  return { kind: 'memory', schemaCheckedWrites, env: {}, repo, async cleanup() {} }
}

const listen = async server => { await new Promise(r => server.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${server.address().port}` }
async function body(req) { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c).toString('utf8') }

// ---- Clerk: real RS256 tokens signed with a test key ------------------------------
export async function startFakeClerk() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const users = new Map()
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer sk_test_fake') { res.writeHead(401); res.end('{}'); return }
    const match = /^\/v1\/users\/([^/]+)$/.exec(req.url)
    const u = match && users.get(decodeURIComponent(match[1]))
    res.writeHead(u ? 200 : 404, { 'content-type': 'application/json' })
    res.end(JSON.stringify(u || { errors: [{ code: 'resource_not_found' }] }))
  })
  const url = await listen(server)
  const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return {
    env: { CLERK_SECRET_KEY: 'sk_test_fake', CLERK_API_URL: url, CLERK_JWT_KEY: publicKey.export({ type: 'spki', format: 'pem' }), CLERK_AUTHORIZED_PARTIES: 'http://localhost:5173' },
    addUser({ email, verified = true, firstName = '', lastName = '', id = `user_${randomUUID().slice(0, 8)}` }) {
      users.set(id, { id, first_name: firstName, last_name: lastName, image_url: null, primary_email_address_id: 'em_1', email_addresses: [{ id: 'em_1', email_address: email, verification: { status: verified ? 'verified' : 'unverified' } }] })
      return id
    },
    token(sub, { expiresIn = 600, azp = 'http://localhost:5173', key = privateKey, alg = 'RS256' } = {}) {
      const now = Math.floor(Date.now() / 1000)
      const head = b64({ alg, kid: 'test', typ: 'JWT' })
      const payload = b64({ sub, sid: `sess_${randomUUID().slice(0, 6)}`, iat: now, nbf: now - 1, exp: now + expiresIn, azp, iss: 'https://clerk.test' })
      const signer = createSign('RSA-SHA256'); signer.update(`${head}.${payload}`)
      return `${head}.${payload}.${signer.sign(key).toString('base64url')}`
    },
    otherKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey,
    close: () => new Promise(r => server.close(r)),
  }
}

// ---- Cloudinary: verifies upload signatures exactly as Cloudinary documents ---------
export async function startFakeCloudinary() {
  const secret = 'cloud-secret-test'
  const resources = new Map()
  const remote = new Map()
  const deleted = []
  const auth = `Basic ${Buffer.from(`cloud-key:${secret}`).toString('base64')}`
  const server = createServer(async (req, res) => {
    const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)) }
    const url = new URL(req.url, 'http://x')
    if (req.method === 'GET' && url.pathname.startsWith('/v1_1/test-cloud/resources/image/upload/')) {
      if (req.headers.authorization !== auth) return send(401, {})
      const id = decodeURIComponent(url.pathname.slice('/v1_1/test-cloud/resources/image/upload/'.length))
      return resources.has(id) ? send(200, resources.get(id)) : send(404, { error: { message: 'Resource not found' } })
    }
    if (req.method === 'DELETE' && url.pathname === '/v1_1/test-cloud/resources/image/upload') {
      if (req.headers.authorization !== auth) return send(401, {})
      const ids = url.searchParams.getAll('public_ids[]')
      for (const id of ids) { resources.delete(id); deleted.push(id) }
      return send(200, { deleted: Object.fromEntries(ids.map(id => [id, 'deleted'])) })
    }
    if (req.method === 'POST' && url.pathname === '/v1_1/test-cloud/image/upload') {
      const fields = Object.fromEntries(new URLSearchParams(await body(req)))
      const { file, api_key: key, signature, ...signed } = fields
      if (key !== 'cloud-key' || signature !== signatureFor(signed, secret)) return send(401, { error: { message: 'Invalid Signature' } })
      const source = remote.get(file)
      if (!source) return send(400, { error: { message: 'Resource not found - remote image could not be fetched' } })
      const resource = { public_id: signed.public_id, secure_url: source.url, format: source.format, bytes: source.bytes, width: 800, height: 600 }
      resources.set(signed.public_id, resource)
      return send(200, resource)
    }
    send(404, {})
  })
  const url = await listen(server)
  return {
    env: { CLOUDINARY_CLOUD_NAME: 'test-cloud', CLOUDINARY_API_KEY: 'cloud-key', CLOUDINARY_API_SECRET: secret, CLOUDINARY_API_URL: url, CLOUDINARY_FOLDER: 'test' },
    // What a browser does with the signed fields: Cloudinary rejects a bad signature.
    browserUpload(fields, { format = 'jpg', bytes = 120000, url: secureUrl }) {
      const { api_key: key, signature, ...signed } = fields
      if (key !== 'cloud-key' || signature !== signatureFor(signed, secret)) throw new Error('Cloudinary would reject this signature')
      const resource = { public_id: fields.public_id, secure_url: secureUrl || `https://res.cloudinary.test/${fields.public_id}.${format}`, format, bytes, width: 800, height: 600 }
      resources.set(fields.public_id, resource)
      return resource
    },
    addRemote(url, { format = 'jpg', bytes = 90000, servedAs }) { remote.set(url, { format, bytes, url: servedAs || url }) },
    deleted, resources,
    close: () => new Promise(r => server.close(r)),
  }
}
