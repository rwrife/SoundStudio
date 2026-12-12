import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeWav } from '../src/shared/audioDecoder'

function wav(encoding: number, bitsPerSample: number, samples: number[], channelCount = 1) {
  const bytesPerSample = bitsPerSample / 8
  const dataLength = samples.length * bytesPerSample
  const bytes = new Uint8Array(44 + dataLength + (dataLength % 2))
  const view = new DataView(bytes.buffer)
  bytes.set(Buffer.from('RIFF'), 0)
  view.setUint32(4, bytes.length - 8, true)
  bytes.set(Buffer.from('WAVEfmt '), 8)
  view.setUint32(16, 16, true)
  view.setUint16(20, encoding, true)
  view.setUint16(22, channelCount, true)
  view.setUint32(24, 48000, true)
  view.setUint32(28, 48000 * channelCount * bytesPerSample, true)
  view.setUint16(32, channelCount * bytesPerSample, true)
  view.setUint16(34, bitsPerSample, true)
  bytes.set(Buffer.from('data'), 36)
  view.setUint32(40, dataLength, true)
  samples.forEach((sample, index) => {
    const offset = 44 + index * bytesPerSample
    if (encoding === 3) {
      if (bitsPerSample === 32) view.setFloat32(offset, sample, true)
      else view.setFloat64(offset, sample, true)
    } else if (bitsPerSample === 8) view.setUint8(offset, sample)
    else if (bitsPerSample === 16) view.setInt16(offset, sample, true)
    else if (bitsPerSample === 24) {
      view.setUint8(offset, sample & 0xff)
      view.setUint8(offset + 1, (sample >> 8) & 0xff)
      view.setUint8(offset + 2, (sample >> 16) & 0xff)
    } else view.setInt32(offset, sample, true)
  })
  return bytes
}

test('decodes interleaved PCM channels and integer widths into normalized samples', () => {
  const stereo = decodeWav(wav(1, 16, [-32768, 16384, 0, -8192], 2))
  assert.deepEqual(stereo.channels.map(channel => [...channel]), [[-1, 0], [0.5, -0.25]])
  assert.equal(stereo.sampleRate, 48000)
  assert.equal(stereo.bitsPerSample, 16)
  assert.equal(stereo.encoding, 'pcm')

  assert.deepEqual([...decodeWav(wav(1, 8, [0, 128, 255])).channels[0]], [-1, 0, 127 / 128])
  assert.deepEqual([...decodeWav(wav(1, 24, [-8388608, 0, 8388607])).channels[0]], [-1, 0, Math.fround(8388607 / 8388608)])
  const pcm32 = decodeWav(wav(1, 32, [-2147483648, 0, 2147483647])).channels[0]
  assert.deepEqual([...pcm32], [-1, 0, 1 - 2 ** -24])
})

test('decodes IEEE float WAV and accepts a byte view with a nonzero offset', () => {
  const file = wav(3, 32, [-1, 0.125, 1])
  const wrapped = new Uint8Array(file.length + 4)
  wrapped.set(file, 2)
  const decoded = decodeWav(wrapped.subarray(2, 2 + file.length))
  assert.deepEqual([...decoded.channels[0]], [-1, 0.125, 1])
  assert.equal(decoded.encoding, 'ieee-float')
  const double = decodeWav(wav(3, 64, [-1, 0.125, 1 - 2 ** -25])).channels[0]
  assert.deepEqual([...double], [-1, 0.125, 1 - 2 ** -24])
})

test('rejects malformed, unsupported, partial-frame, and invalid floating-point WAV data', () => {
  const invalidHeader = wav(1, 16, [0])
  invalidHeader[0] = 0
  assert.throws(() => decodeWav(invalidHeader), /RIFF\/WAVE/)

  const partialFrame = wav(1, 16, [0])
  new Uint8Array(partialFrame.buffer, 44, 1)[0] = 0
  new DataView(partialFrame.buffer).setUint32(40, 1, true)
  assert.throws(() => decodeWav(partialFrame), /complete audio frames/)

  const unsupportedDepth = wav(1, 16, [0])
  new DataView(unsupportedDepth.buffer).setUint16(34, 12, true)
  assert.throws(() => decodeWav(unsupportedDepth), /bit depth/)
  assert.throws(() => decodeWav(wav(3, 32, [1.01])), /out-of-range/)
  assert.throws(() => decodeWav(wav(3, 32, [Number.NaN])), /non-finite/)
})
