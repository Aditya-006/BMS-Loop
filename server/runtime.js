// Builds the app with real dependencies (MongoDB, Clerk, Cloudinary, models).
// Cached per process so warm Vercel instances reuse the connection pool.

import { loadPolicy, loadEnv, ROOT_DIR } from './config.js'
import { createApp } from './app.js'
import { createPipeline } from './pipeline/index.js'
import { createMongoRepo } from './db/mongoRepo.js'
import { createClerk } from './integrations/clerk.js'
import { createCloudinary } from './integrations/cloudinary.js'

export function getApp() {
  if (!globalThis.__bmsloopApp) {
    const env = loadEnv()
    const config = loadPolicy()
    globalThis.__bmsloopApp = createApp({
      env, config,
      repo: createMongoRepo({ env }),
      clerk: createClerk(env),
      cloudinary: createCloudinary(env),
      pipeline: createPipeline({ config, env, rootDir: ROOT_DIR }),
    })
  }
  return globalThis.__bmsloopApp
}
