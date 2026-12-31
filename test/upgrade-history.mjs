// Rebuild the real writers without checking out branches or reusing mutable sibling dist trees.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pins from './history.json' with { type: 'json' }

const root = resolve(import.meta.dirname, '..')
const publisher = 'media-publisher-core'
const only = process.argv.slice(2)
const all = Array.from({ length: 26 }, (_, i) => '0.1.0-alpha.' + (i + 2))
assert.deepEqual(Object.keys(pins[publisher]).sort(), [...all].sort(), 'Expected every publisher from alpha.2 through alpha.27')
const versions = only.length ? only.map(n => '0.1.0-alpha.' + n) : all
if (!versions.every(v => Object.hasOwn(pins[publisher], v)) || new Set(versions).size !== versions.length)
  throw Error('Specify distinct publisher alpha numbers from 2 through 27, or omit for all versions')

const scratch = mkdtempSync(join(tmpdir(), 'publisher-history-'))
const built = new Map()
function build(repo, version) {
  const sha = pins[repo]?.[version]
  assert.match(sha ?? '', /^[0-9a-f]{40}$/, 'Missing historical pin for ' + repo + ' ' + version)
  const id = repo + '-' + version
  if (built.has(id)) return built.get(id)
  const dir = join(scratch, id)
  const modules = join(dir, 'node_modules')
  mkdirSync(join(modules, '@kongbu0621'), { recursive: true })
  const git = ['-C', resolve(root, '..', repo), 'archive', '--format=tar', sha]
  console.log('Building', repo, version, sha)
  const input = execFileSync('git', git, { maxBuffer: 64 * 1024 * 1024 })
  execFileSync('tar', ['-xf', '-', '-C', dir], { input })
  const metadata = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  assert.equal(metadata.name, '@kongbu0621/' + repo)
  assert.equal(metadata.version, version)
  for (const tool of ['typescript', '@types', 'undici-types'])
    symlinkSync(join(root, 'node_modules', tool), join(modules, tool), 'junction')
  for (const [name, peerVersion] of Object.entries(metadata.peerDependencies ?? {})) {
    const child = name.split('/')[1]
    assert.equal(name, '@kongbu0621/' + child)
    assert.ok(Object.hasOwn(pins, child))
    symlinkSync(build(child, peerVersion), join(modules, name), 'junction')
  }
  // Compile with the installed toolchain. Do not run historical npm lifecycle scripts.
  execFileSync(process.execPath, [join(modules, 'typescript/bin/tsc'), '-p', 'tsconfig.json'],
    { cwd: dir, stdio: 'inherit' })
  built.set(id, dir)
  return dir
}

try {
  for (const version of versions) {
    const prior = build(publisher, version)
    const run = script => execFileSync(process.execPath, [join(root, 'test', script), prior],
      { cwd: root, stdio: 'inherit' })
    run('upgrade.mjs') // also checks the alpha.23 display transition
    if (version === '0.1.0-alpha.6') run('upgrade-release.mjs')
    if (version === '0.1.0-alpha.14') run('upgrade-draft.mjs')
    console.log('PASS upgrade', version)
  }
  console.log(versions.length, 'historical publisher versions passed')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
