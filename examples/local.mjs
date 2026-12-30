export function asset(ch = 'a', image = false) {
  const sha256 = createHash('sha256').update(Buffer.alloc(100, ch)).digest('hex')
  return {
    sha256,
    byteLength: 100,
    primary: 0,
    report: {
      inputSha256: sha256,
      byteLength: 100,
      schema: 'Inspection/v1',
      configDigest: 'c'.repeat(64),
      toolchainDigest: 'd'.repeat(64),
      // Synthetic output of the reference inspector for these fixture bytes.
      inspector: '0.1.0-alpha.2', reason: 'REQUEST_COVERED', sampleMs: null, audioSignal: 'UNKNOWN',
      tools: {
        ffprobe: 'fixture', ffmpeg: 'fixture',
        binding: '905f722801b3423b71229237dedec305a925dba80a95cb5ff140fa850153d8b5'
      },
      ...(image ? {
        imageIntegrity: 'PNG_CRC_IEND', imageCheckVersion: 6,
        imageAspectChecked: true, imageDisplayVersion: 1
      } : { containerIntegrity: 'ISO_BOXES' }),
      mode: 'FULL',
      status: 'COMPLETE',
      inventoryComplete: true,
      format: image ? 'png_pipe' : 'mov',
      containerDuration: null,
      streamInventory: [
        { index: 0, attached: false, kind: 'video', width: 120, height: 160, streamDuration: null,
          default: true, codec: image ? 'png' : 'mpeg4', language: null, rotation: 0, pixelAspect: '1:1',
          displayWidth: 120, displayHeight: 160, displayTransformVerified: true, timeBase: '1/10',
          startPts: null, declaredFrames: null, ...(!image ? { geometryFrames: 10 } : {}) },
      ],
      checkedStreams: [
        { index: 0, status: 'COMPLETE', mode: 'FULL', reason: 'EOF', frames: image ? 1 : 10, exitCode: 0,
          range: { start: '0', end: image ? '1' : '10', timeBase: '1/10' } },
      ],
    },
  }
}

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { simulatedTargets } from '@kongbu0621/media-publisher-core'
import { Publisher, createPlan, approvalFor } from '@kongbu0621/media-publisher-core/engine'
import { SimulatedHost, SimulatedPlatform } from '@kongbu0621/media-publisher-core/simulation'

// Synthetic bytes and inspection reports. No real accounts or network calls.
export function input() {
  return structuredClone({
    video: asset(), asOf: 100, targets: simulatedTargets().map((t, i) => ({
      ...t, mode: 'DIRECT', fields: { title: '北碚', visibility: 'private' }, cover: asset(i ? 'b' : 'c', true)
    }))
  })
}
export const media = {
  async open(file) {
    const ch = ['a', 'b', 'c', 'd'].find(s => asset(s).sha256 === file.sha256)
    if (!ch) throw Error('Unknown fixture')
    return { async read() { return Buffer.alloc(100, ch) }, close() { } }
  }
}
if (import.meta.main) {
  const directory = mkdtempSync(join(tmpdir(), 'publisher-'))
  const adapter = new SimulatedPlatform(directory, { initialize: true, lost: d => d.platform === 'beta' })
  const host = new SimulatedHost(directory, adapter, { initialize: true, clock: () => 100 })
  const engine = new Publisher({ directory, host, adapter, media, initialize: true })
  try {
    engine.recover()
    const plan = createPlan(input())
    const approval = approvalFor('demo', 'ok', plan, 100, 1000, 'user', 'test')
    host.approve(plan, approval)
    const { targets } = engine.confirm('demo', plan, approval)
    const results = await Promise.allSettled(targets.map(t => engine.run(t.targetId, t.version)))
    for (const result of results) if (result.status === 'rejected') console.log(result.reason.message)
    console.log(engine.get('demo').targets.map(t => t.state))
    await engine.reconcile(targets[1].targetId)
    console.log('Verified', engine.get('demo').verified, 'received', adapter.hits().length)
  } finally {
    await engine.close()
    host.close()
    adapter.close()
    rmSync(directory, { recursive: true })
  }
}
