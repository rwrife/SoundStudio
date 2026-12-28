export interface DecodedWav {
  sampleRate: number
  bitsPerSample: number
  encoding: 'pcm' | 'ieee-float'
  channels: Float32Array[]
}

const pcmBits = new Set([8, 16, 24, 32])
const maximumDecodedBytes = 512 * 1024 * 1024
const extensibleFormat = 0xfffe
// Bytes 2-15 shared by the KSDATAFORMAT_SUBTYPE_PCM and _IEEE_FLOAT GUIDs; bytes 0-1 hold the format code.
const subformatGuidTail = [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]

/** Decodes supported interleaved RIFF/WAVE samples to normalized planar PCM without modifying the input. */
export function decodeWav(bytes: Uint8Array): DecodedWav {
  if (bytes.length < 12) throw new Error('The WAV file is truncated.')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ascii = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length))
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') throw new Error('The file is not RIFF/WAVE audio.')

  const containerEnd = view.getUint32(4, true) + 8
  if (containerEnd < 12 || containerEnd > bytes.length) throw new Error('The WAV container is truncated or invalid.')

  let format: { encoding: number; channels: number; sampleRate: number; byteRate: number; blockAlign: number; bitsPerSample: number } | undefined
  let dataOffset: number | undefined
  let dataLength: number | undefined
  let offset = 12
  for (; offset + 8 <= containerEnd;) {
    const id = ascii(offset, 4)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    const end = body + size
    if (end > containerEnd) throw new Error(`The WAV ${id.trim() || 'chunk'} chunk is truncated.`)
    if (id === 'fmt ') {
      if (format || size < 16) throw new Error('The WAV format chunk is invalid.')
      let encoding = view.getUint16(body, true)
      if (encoding === extensibleFormat) {
        // WAVE_FORMAT_EXTENSIBLE: the real format lives in the subformat GUID. Accept only PCM or IEEE float whose
        // valid bits fill the container, so samples decode exactly as their non-extensible equivalents.
        const extensionSize = size >= 18 ? view.getUint16(body + 16, true) : 0
        if (extensionSize < 22 || extensionSize > size - 18) throw new Error('The WAV extensible format chunk is invalid.')
        const subformat = view.getUint16(body + 24, true)
        if (subformatGuidTail.some((value, index) => bytes[body + 26 + index] !== value) || (subformat !== 1 && subformat !== 3)) {
          throw new Error('Unsupported WAV extensible subformat.')
        }
        if (view.getUint16(body + 18, true) !== view.getUint16(body + 14, true)) {
          throw new Error('WAV extensible files with padded sample containers are not supported.')
        }
        encoding = subformat
      }
      format = {
        encoding,
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        byteRate: view.getUint32(body + 8, true),
        blockAlign: view.getUint16(body + 12, true),
        bitsPerSample: view.getUint16(body + 14, true)
      }
    } else if (id === 'data') {
      if (dataOffset !== undefined) throw new Error('The WAV file contains multiple data chunks.')
      dataOffset = body
      dataLength = size
    }
    offset = end + (size % 2)
    if (offset > containerEnd) throw new Error('The WAV chunk padding is truncated.')
  }
  if (offset !== containerEnd) throw new Error('The WAV container has a truncated chunk header.')

  if (!format || dataOffset === undefined || dataLength === undefined) throw new Error('The WAV file is missing its format or audio data.')
  const { encoding, channels: channelCount, sampleRate, byteRate, blockAlign, bitsPerSample } = format
  if (encoding !== 1 && encoding !== 3) throw new Error(`Unsupported WAV encoding: ${encoding}.`)
  if (!Number.isSafeInteger(sampleRate) || sampleRate < 8000 || sampleRate > 384000) throw new Error(`Unsupported sample rate: ${sampleRate} Hz.`)
  if (channelCount < 1 || channelCount > 8) throw new Error(`Unsupported channel count: ${channelCount}.`)
  if ((encoding === 1 && !pcmBits.has(bitsPerSample)) || (encoding === 3 && bitsPerSample !== 32 && bitsPerSample !== 64)) {
    throw new Error(`Unsupported WAV bit depth: ${bitsPerSample}.`)
  }
  const bytesPerSample = bitsPerSample / 8
  if (blockAlign !== channelCount * bytesPerSample || sampleRate * blockAlign > 0xffffffff || byteRate !== sampleRate * blockAlign) {
    throw new Error('The WAV block alignment is invalid.')
  }
  const frameCount = dataLength / blockAlign
  if (!Number.isSafeInteger(frameCount) || frameCount < 1) throw new Error('The WAV file contains no complete audio frames.')
  if (frameCount * channelCount * Float32Array.BYTES_PER_ELEMENT > maximumDecodedBytes) throw new Error('The decoded WAV audio exceeds 512 MiB.')

  const decoded = Array.from({ length: channelCount }, () => new Float32Array(frameCount))
  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let channel = 0; channel < channelCount; channel += 1) {
      const sampleOffset = dataOffset + frame * blockAlign + channel * bytesPerSample
      let sample: number
      if (encoding === 3) {
        sample = bitsPerSample === 32 ? view.getFloat32(sampleOffset, true) : view.getFloat64(sampleOffset, true)
      } else if (bitsPerSample === 8) {
        sample = (view.getUint8(sampleOffset) - 128) / 128
      } else if (bitsPerSample === 16) {
        sample = view.getInt16(sampleOffset, true) / 32768
      } else if (bitsPerSample === 24) {
        const unsigned = view.getUint8(sampleOffset) | (view.getUint8(sampleOffset + 1) << 8) | (view.getUint8(sampleOffset + 2) << 16)
        sample = (unsigned & 0x800000 ? unsigned - 0x1000000 : unsigned) / 8388608
      } else {
        sample = view.getInt32(sampleOffset, true) / 2147483648
      }
      if (!Number.isFinite(sample) || sample < -1 || sample > 1) throw new Error('The WAV contains a non-finite or out-of-range sample.')
      const normalized = Math.fround(sample)
      decoded[channel][frame] = normalized === 1 && sample < 1
        ? 1 - 2 ** -24
        : normalized === -1 && sample > -1
          ? -1 + 2 ** -24
          : normalized
    }
  }

  return { sampleRate, bitsPerSample, encoding: encoding === 1 ? 'pcm' : 'ieee-float', channels: decoded }
}
