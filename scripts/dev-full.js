// Starts the API server (server/index.js) and the Vite dev server together.
import { spawn } from 'node:child_process'

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const children = [
  spawn(process.execPath, ['server/index.js'], { stdio: 'inherit' }),
  spawn(npm, ['run', 'dev'], { stdio: 'inherit', shell: process.platform === 'win32' }),
]
const stop = () => { for (const child of children) child.kill() }
for (const child of children) child.on('exit', code => { stop(); process.exit(code ?? 0) })
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
