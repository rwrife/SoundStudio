import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measureIntegratedLoudness } from '../src/shared/audioLoudness'

const RATE = 48000

/** Concatenated 1 kHz sine segments, each [peak level in dBFS, seconds], as in EBU Tech 3341. */
function sine(segments: Array<[number, number]>, rate = RATE, frequency = 1000) {
  const frames = segments.reduce((sum, [, seconds]) => sum + Math.round(seconds * rate), 0)
  const channel = new Float32Array(frames)
  let frame = 0
  for (const [level, seconds] of segments) {
    const amplitude = 10 ** (level / 20)
    for (const end = frame + Math.round(seconds * rate); frame < end; frame += 1) channel[frame] = amplitude * Math.sin(2 * Math.PI * frequency * frame / rate)
  }
  return channel
}
const stereo = (channel: Float32Array) => [channel, channel.slice()]
const measure = (channels: Float32Array[], rate = RATE) => measureIntegratedLoudness(channels, rate, { startFrame: 0, endFrame: channels[0].length })

test('matches EBU Tech 3341 stereo sine cases within its 0.1 LU tolerance', () => {
  const cases: Array<[string, Array<[number, number]>]> = [
    ['case 1: -23 dBFS', [[-23, 20]]],
    ['case 2: -33 dBFS', [[-33, 20]]],
    ['case 3: relative gate', [[-36, 10], [-23, 60], [-36, 10]]],
    ['case 4: absolute and relative gates', [[-72, 10], [-36, 10], [-23, 60], [-36, 10], [-72, 10]]],
    ['case 5: level changes', [[-26, 20], [-20, 20.1], [-26, 20]]]
  ]
  for (const [name, segments] of cases) {
    const expected = name.startsWith('case 2') ? -33 : -23
    const report = measure(stereo(sine(segments)))
    assert.equal(report.unavailableReason, null, name)
    assert.ok(Math.abs(report.integratedLufs! - expected) <= 0.1, `${name}: ${report.integratedLufs}`)
  }
})

test('reports gate counts, block timing and other sample rates', () => {
  const report = measure(stereo(sine([[-72, 10], [-23, 10]])))
  assert.equal(report.algorithm, 'bs1770-4-integrated-v1')
  assert.equal(report.stepFrames, 4800)
  assert.equal(report.blockFrames, 19200)
  assert.equal(report.totalBlocks, 197)
  assert.ok(report.gatedBlocks >= 97 && report.gatedBlocks <= 101, String(report.gatedBlocks))
  assert.ok(Math.abs(report.relativeGateLufs! - -33) <= 0.1, String(report.relativeGateLufs))
  const cd = measure(stereo(sine([[-23, 5]], 44100)), 44100)
  assert.ok(Math.abs(cd.integratedLufs! - -23) <= 0.1, String(cd.integratedLufs))
})

test('weights a mono channel as one BS.1770 channel', () => {
  const report = measure([sine([[0, 5]])])
  assert.ok(Math.abs(report.integratedLufs! - -3.01) <= 0.1, String(report.integratedLufs))
})

test('measures only the selected range without modifying the source', () => {
  const channel = sine([[-40, 2], [-23, 2]])
  const before = channel.slice()
  const report = measureIntegratedLoudness([channel], RATE, { startFrame: 2 * RATE, endFrame: 4 * RATE })
  assert.ok(Math.abs(report.integratedLufs! - -26.01) <= 0.1, String(report.integratedLufs))
  assert.deepEqual(report.range, { startFrame: 2 * RATE, endFrame: 4 * RATE })
  assert.deepEqual(channel, before)
})

test('reports unavailable loudness instead of inventing a value', () => {
  assert.equal(measure([new Float32Array(RATE)]).unavailableReason, 'below-absolute-gate')
  assert.equal(measure([new Float32Array(RATE)]).integratedLufs, null)
  assert.equal(measure([sine([[-23, 0.399]])]).unavailableReason, 'range-shorter-than-block')
  const surround = Array.from({ length: 6 }, () => sine([[-23, 1]]))
  assert.equal(measure(surround).unavailableReason, 'unsupported-channel-count')
  assert.equal(measure([sine([[-23, 1]], 4000)], 4000).unavailableReason, 'unsupported-sample-rate')
})

test('rejects invalid loudness input', () => {
  assert.throws(() => measureIntegratedLoudness([], RATE, { startFrame: 0, endFrame: 1 }), /channels/)
  assert.throws(() => measureIntegratedLoudness([Float32Array.of(0, 2)], RATE, { startFrame: 0, endFrame: 2 }), /invalid normalized PCM/)
  assert.throws(() => measureIntegratedLoudness([Float32Array.of(0)], RATE, { startFrame: 0, endFrame: 2 }), /range/)
})
