// MongoDB Atlas connection (Mongoose).
//
// One connection pool per server process / warm Vercel function instance,
// cached on globalThis so it is reused across invocations instead of opening a
// new connection per request. Commands are not buffered: if the database is
// unreachable, requests fail fast with 503 instead of hanging.

import mongoose from 'mongoose'
import { HttpError } from '../http.js'

const cache = globalThis.__bmsloopMongo ?? (globalThis.__bmsloopMongo = { conn: null, promise: null })

mongoose.set('strictQuery', true)
// Strips $-operators from query filters built from user input (NoSQL injection guard).
mongoose.set('sanitizeFilter', true)
mongoose.set('bufferCommands', false)

export async function connectMongo(env = process.env) {
  const state = mongoose.connection.readyState // 0 disconnected, 1 connected, 2 connecting, 3 disconnecting
  if (cache.conn && state === 1) return cache.conn
  if (!env.MONGODB_URI) throw new HttpError(503, 'Database is not configured (MONGODB_URI is missing).')
  // After an explicit disconnect the cached promise is stale: connect again.
  if (state === 0 || state === 3) { cache.conn = null; cache.promise = null }
  if (!cache.promise) {
    cache.promise = mongoose.connect(env.MONGODB_URI, {
      dbName: env.MONGODB_DB || 'bmsloop',
      maxPoolSize: Number(env.MONGODB_MAX_POOL_SIZE) || 10,
      minPoolSize: 0,
      serverSelectionTimeoutMS: Number(env.MONGODB_SERVER_SELECTION_TIMEOUT_MS) || 5000,
      socketTimeoutMS: 45000,
      retryWrites: true,
      appName: 'bms-loop',
      autoIndex: env.MONGODB_AUTO_INDEX === 'true',
    }).then(m => m).catch(error => {
      cache.promise = null // allow a retry on the next request
      throw error
    })
  }
  try {
    cache.conn = await cache.promise
    return cache.conn
  } catch (error) {
    console.error('[db] connection failed:', error.message)
    throw new HttpError(503, 'The database is temporarily unavailable. Please try again shortly.')
  }
}

export async function disconnectMongo() {
  await mongoose.disconnect()
  cache.conn = null
  cache.promise = null
}

export { isDatabaseError } from './dbErrors.js'
