import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const DATA_DIR = resolve(ROOT_DIR, 'server/data')

// Minimal .env reader (no dependency). Real environment variables win.
export function loadEnv(file = resolve(ROOT_DIR, '.env')) {
  const env = {}
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i.exec(line)
      if (!match || line.trim().startsWith('#')) continue
      env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2')
    }
  }
  return { ...env, ...process.env }
}

export function loadPolicy(file = resolve(ROOT_DIR, 'server/policy.config.json')) {
  const config = JSON.parse(readFileSync(file, 'utf8'))
  const t = config.thresholds
  for (const key of ['allowMinConfidence', 'rejectMinConfidence', 'modelDisagreementAllowConfidence', 'baselineAllowedConfidence']) {
    if (typeof t[key] !== 'number' || t[key] < 0 || t[key] > 1) throw new Error(`policy.config.json: thresholds.${key} must be a number between 0 and 1`)
  }
  for (const [rule, value] of Object.entries(config.campusRules)) {
    if (!rule.startsWith('_') && !['allowed', 'review', 'prohibited'].includes(value)) throw new Error(`policy.config.json: campusRules.${rule} must be allowed, review or prohibited`)
  }
  return config
}
