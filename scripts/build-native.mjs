import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'resources', 'native')

if (process.platform === 'darwin') {
  execFileSync('sh', [join(root, 'scripts', 'build-native.sh')], { cwd: root, stdio: 'inherit' })
} else if (process.platform === 'win32') {
  mkdirSync(out, { recursive: true })
  copyFileSync(join(root, 'native', 'nowplaying', 'nowplaying.ps1'), join(out, 'nowplaying.ps1'))
}
