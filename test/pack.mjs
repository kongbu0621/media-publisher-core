import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, cpSync, readFileSync, existsSync, mkdirSync, rmSync, writeFileSync, lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const dir = mkdtempSync(join(tmpdir(), 'core-install-'))
const consumer = join(dir, 'consumer')
const name = '@kongbu0621/media-publisher-core'
const run = (cwd, cmd, ...args) => execFileSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } })
try {
  mkdirSync(consumer)
  const archives = []
  for (const src of ['../media-quality-core', '../media-platform-specs', '../async-resource-scope', '.']) {
    const root = resolve(src)
    const metadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const stage = join(dir, metadata.name.split('/')[1])
    mkdirSync(stage)
    for (const f of ['package.json', 'README.md', 'LICENSE', 'dist', 'examples', 'docs/API.md', 'docs/AUTHORITY.md', 'docs/DATABASE.md', 'docs/DELIVERY.md']) {
      const from = join(root, f)
      if (existsSync(from)) cpSync(from, join(stage, f), { recursive: true })
    }
    const [info] = JSON.parse(run(stage, 'npm', 'pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', dir))
    if (src === '.') {
      const files = info.files.map(f => f.path)
      assert.deepEqual(files.sort(), [...metadata.files, 'package.json', 'README.md'].sort())
      console.log(info.filename, info.integrity)
    }
    archives.push(join(dir, info.filename))
  }
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  run(consumer, 'npm', 'install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', ...archives)
  const installed = join(consumer, 'node_modules', name)
  assert.equal(lstatSync(installed).isSymbolicLink(), false)
  cpSync(join(installed, 'examples/local.mjs'), join(consumer, 'run.mjs'))
  // Execute as an external user. Node resolves only the installed dependencies.
  const out = run(consumer, process.execPath, 'run.mjs')
  assert.match(out, /PUBLISHED.*UNKNOWN/)
  assert.match(out, /Verified 2 received 2/)
  run(consumer, process.execPath, '--input-type=module', '-e',
    `import {plan,comparePreview,prepareLocalKit} from '${name}';import {input} from './run.mjs';
    const x=input();for(const t of x.targets)delete t.mode;
    const kit=prepareLocalKit({platform:'douyin', video:x.video, title:'demo', description:'', tags:[]});
    if(kit.destination.mode!=='LOCAL_ONLY')process.exit(1);
    if(!comparePreview(plan(x),x).same)process.exit(1)`)
  cpSync('test/engine.types.ts', join(consumer, 'usage.ts'))
  cpSync('node_modules/@types/node', join(consumer, 'node_modules/@types/node'), { recursive: true })
  cpSync('node_modules/undici-types', join(consumer, 'node_modules/undici-types'), { recursive: true })
  run(consumer, process.execPath, resolve('node_modules/typescript/bin/tsc'), '--noEmit', '--strict',
    '--exactOptionalPropertyTypes', '--target', 'ES2024', '--module', 'NodeNext', 'usage.ts')
  console.log('Isolated type check, preview and recovery passed')
} finally { rmSync(dir, { recursive: true, force: true }) }
