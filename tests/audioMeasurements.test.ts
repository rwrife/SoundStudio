import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLoopSeamPreview, findQuietSpans, measureAudio } from '../src/shared/audioMeasurements'

test('builds a bounded, marked tail-to-head seam excerpt without modifying the source', () => {
  const source = Float32Array.of(-1, -0.5, 0, 0.25, 0.5, 0.75, 1)
  const preview = createLoopSeamPreview([source], 8, { startFrame: 1, endFrame: 6 })
  assert.equal(preview.algorithm, 'loop-seam-excerpt-v1')
  assert.equal(preview.tailStartFrame, 4)
  assert.equal(preview.boundaryOffsetFrames, 2)
  assert.equal(preview.headEndFrame, 3)
  assert.deepEqual([...preview.channels[0]], [0.5, 0.75, -0.5, 0])
  assert.deepEqual([...source], [-1, -0.5, 0, 0.25, 0.5, 0.75, 1])
})

test('clamps short-file seam excerpts to the analyzed range and rejects invalid excerpts', () => {
  const preview = createLoopSeamPreview([Float32Array.of(0.25, -0.25)], 4, { startFrame: 0, endFrame: 2 })
  assert.deepEqual([...preview.channels[0]], [-0.25, 0.25])
  assert.throws(() => createLoopSeamPreview([Float32Array.of(0, 1.1)], 4, { startFrame: 0, endFrame: 2 }), /invalid normalized PCM/)
})

test('measures silence and DC offset without modifying samples', () => {
  const silence = Float32Array.of(0, 0, 0)
  const offset = Float32Array.of(0.25, 0.25, 0.25)
  const report = measureAudio([silence, offset], 48000, { startFrame: 0, endFrame: 3 })
  assert.deepEqual(report, {
    algorithm: 'normalized-pcm-v2', sampleRate: 48000, range: { startFrame: 0, endFrame: 3 },
    channels: [
      { samplePeak: 0, rms: 0, dcOffset: 0, fullScaleSamples: 0, boundaryStep: 0, maximumAdjacentStep: 0, maximumAdjacentStepFrame: 1 },
      { samplePeak: 0.25, rms: 0.25, dcOffset: 0.25, fullScaleSamples: 0, boundaryStep: 0, maximumAdjacentStep: 0, maximumAdjacentStepFrame: 1 }
    ]
  })
  assert.deepEqual([...offset], [0.25, 0.25, 0.25])
})

test('measures each channel and selected loop range independently', () => {
  const report = measureAudio([
    Float32Array.of(1, -0.5, 0.5, 0.25, -1),
    Float32Array.of(1, 0, 0.25, -0.5, -1)
  ], 44100, { startFrame: 1, endFrame: 4 })
  assert.equal(report.channels[0].samplePeak, 0.5)
  assert.equal(report.channels[0].boundaryStep, -0.75)
  assert.equal(report.channels[0].fullScaleSamples, 0)
  assert.equal(report.channels[1].boundaryStep, 0.5)
  assert.ok(Math.abs(report.channels[1].dcOffset + 1 / 12) < 1e-12)
  assert.ok(Math.abs(report.channels[1].rms - Math.sqrt((0.25 ** 2 + 0.5 ** 2) / 3)) < 1e-12)
  assert.equal(report.channels[0].maximumAdjacentStep, 1)
  assert.equal(report.channels[0].maximumAdjacentStepFrame, 2)
})

test('reports internal transitions separately from the loop boundary step', () => {
  const report = measureAudio([Float32Array.of(0, -0.75, 0.75, 0)], 48000, { startFrame: 0, endFrame: 4 })
  assert.equal(report.channels[0].boundaryStep, 0)
  assert.equal(report.channels[0].maximumAdjacentStep, 1.5)
  assert.equal(report.channels[0].maximumAdjacentStepFrame, 2)

  const singleFrame = measureAudio([Float32Array.of(0.25)], 48000, { startFrame: 0, endFrame: 1 })
  assert.equal(singleFrame.channels[0].maximumAdjacentStep, 0)
  assert.equal(singleFrame.channels[0].maximumAdjacentStepFrame, null)
})

test('counts full-scale samples without classifying clipping or loop quality', () => {
  const report = measureAudio([Float32Array.of(1, -1, 1)], 48000, { startFrame: 0, endFrame: 3 })
  assert.equal(report.channels[0].samplePeak, 1)
  assert.equal(report.channels[0].fullScaleSamples, 3)
  assert.equal(report.channels[0].boundaryStep, 0)
  assert.equal(report.channels[0].maximumAdjacentStep, 2)
  assert.equal(report.channels[0].maximumAdjacentStepFrame, 1)
})

test('finds only contiguous spans below an explicit threshold on every channel', () => {
  const report = findQuietSpans([
    Float32Array.of(0, 0.1, 0.2, 0, 0, 0, 0, 0.5),
    Float32Array.of(0, 0.1, 0.3, 0, 0.05, 0, 0, 0.5)
  ], 1000, { startFrame: 1, endFrame: 7 }, Math.fround(0.1), 2)
  assert.deepEqual(report, {
    algorithm: 'all-channels-quiet-v1', sampleRate: 1000, range: { startFrame: 1, endFrame: 7 },
    maximumAmplitude: Math.fround(0.1), minimumDurationFrames: 2,
    spans: [
      { startFrame: 3, endFrame: 7, peak: Math.fround(0.05) }
    ]
  })
})

test('measures low-level ambience without treating it as silence unless an explicit threshold covers it', () => {
  // A deterministic 0.01-amplitude (-40 dBFS) 100 Hz tone over one second.
  const rate = 8000
  const ambience = Float32Array.from({ length: rate }, (_, frame) => 0.01 * Math.sin(2 * Math.PI * 100 * frame / rate))
  const range = { startFrame: 0, endFrame: rate }
  const report = measureAudio([ambience], rate, range)
  assert.ok(Math.abs(report.channels[0].samplePeak - 0.01) < 1e-6)
  assert.ok(Math.abs(report.channels[0].rms - 0.01 / Math.SQRT2) < 1e-6)
  assert.ok(Math.abs(report.channels[0].dcOffset) < 1e-9)
  assert.equal(report.channels[0].fullScaleSamples, 0)

  const minimumDurationMs = 250
  assert.deepEqual(findQuietSpans([ambience], rate, range, 0.001, minimumDurationMs).spans, [], 'Ambience above the threshold is not a quiet span')
  const covered = findQuietSpans([ambience], rate, range, 0.02, minimumDurationMs).spans
  assert.equal(covered.length, 1)
  assert.deepEqual([covered[0].startFrame, covered[0].endFrame], [0, rate])
  assert.ok(covered[0].peak <= Math.fround(0.02))
})

test('uses a ceiling for minimum duration and retains a qualifying trailing span', () => {
  const report = findQuietSpans([Float32Array.of(0, 0, 0, 0)], 2000, { startFrame: 0, endFrame: 4 }, 0, 1.1)
  assert.equal(report.minimumDurationFrames, 3)
  assert.deepEqual(report.spans, [{ startFrame: 0, endFrame: 4, peak: 0 }])
})

test('rejects invalid quiet-span options and invalid samples in the analyzed range', () => {
  const audio = [Float32Array.of(0, NaN)]
  const range = { startFrame: 0, endFrame: 2 }
  assert.throws(() => findQuietSpans(audio, 48000, range, -0.1, 1), /Maximum amplitude/)
  assert.throws(() => findQuietSpans(audio, 48000, range, 0.1, 0), /Minimum duration/)
  assert.throws(() => findQuietSpans(audio, 48000, range, 0.1, Number.MAX_VALUE), /supported range/)
  assert.throws(() => findQuietSpans(audio, 48000, range, 0.1, 1), /invalid normalized PCM/)
})

test('rejects invalid input and malformed ranges', () => {
  const audio = [Float32Array.of(0, 0)]
  assert.throws(() => measureAudio([], 48000, { startFrame: 0, endFrame: 1 }), /channels/)
  assert.throws(() => measureAudio([audio[0], Float32Array.of(0)], 48000, { startFrame: 0, endFrame: 1 }), /equal frame/)
  assert.throws(() => measureAudio(audio, 0, { startFrame: 0, endFrame: 1 }), /Sample rate/)
  for (const range of [{ startFrame: -1, endFrame: 1 }, { startFrame: 0, endFrame: 3 }, { startFrame: 1, endFrame: 1 }, { startFrame: 0.5, endFrame: 2 }]) {
    assert.throws(() => measureAudio(audio, 48000, range), /range/)
  }
  for (const value of [NaN, Infinity, 1.1, -1.1]) {
    assert.throws(() => measureAudio([Float32Array.of(value)], 48000, { startFrame: 0, endFrame: 1 }), /invalid normalized PCM/)
  }
})
