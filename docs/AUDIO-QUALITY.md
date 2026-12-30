# Audio diagnostics foundation

This document describes the read-only WAV decoder and PCM measurement
functions in `src/shared/audioDecoder.ts`, `src/shared/audioMeasurements.ts` and`r
`src/shared/audioLoudness.ts`.
The generated-take preview can run these measurements on demand for WAV takes.

## WAV decoding

`decodeWav` accepts RIFF/WAVE files with interleaved integer PCM at 8, 16, 24,
or 32 bits per sample, or IEEE float at 32 or 64 bits per sample. It returns
one normalized `Float32Array` per channel and rejects malformed chunks,
unsupported encodings, incomplete frames, non-finite float samples, and samples
outside `[-1, 1]`. It reads the supplied bytes only; it does not edit or write
audio. Decoded channel buffers are limited to 512 MiB total.

WAVE_FORMAT_EXTENSIBLE files are accepted when their subformat GUID is PCM or
IEEE float and their valid bits per sample equal the container size. They decode
exactly like the equivalent canonical WAV. The channel mask is not interpreted:
channels keep their file order. Extensible files with padded containers, such as
20 valid bits in a 24-bit container, other subformats, and other containers are
not supported by this decoder.

## Input and ranges

Both algorithms accept decoded, normalized `Float32Array` PCM with one to eight
equal-length channels. Samples must be finite and in `[-1, 1]`; the sample rate
must be a positive integer. An analyzed range is expressed in frames as
`[startFrame, endFrame)`: the start is included and the end is excluded. A
frame's time in seconds is its frame index divided by the sample rate.

The functions inspect only the requested range and never modify the source.
They reject invalid samples encountered in that range. The in-app report
analyzes the full decoded WAV take by default. Users may enter an explicit
half-open frame range for a loop; the range is applied consistently to
measurements, quiet spans, navigation, and the seam audition. A blank end frame
uses the file end. The report displays the selected range and source frame count
and does not assign pass/fail results or use heuristic warnings.
For each channel, the report can move playback to the largest internal sample
step so it can be heard in context. Boundary controls also seek to the first
measured frame or up to 0.25 seconds before the last measured frame. Playback
remains under the user's control. The report can also play a one-shot excerpt
of up to 250 ms from the range's tail followed by up to 250 ms from its head.
The visible frame ranges mark the boundary between those samples. This is an
audition aid, not a loop-quality verdict; when a custom range is selected, the
excerpt uses that range's boundary. A reopened report can audition its saved
range without rerunning checks, using the audio that matched its source hash.

## Per-channel measurements: `normalized-pcm-v2`

`measureAudio` returns one result per input channel:

| Field | Definition | Units |
|---|---|---|
| `samplePeak` | Largest absolute sample value in the range. | Normalized linear amplitude |
| `rms` | Square root of the mean squared samples in the range. | Normalized linear amplitude |
| `dcOffset` | Mean signed sample value in the range. | Normalized linear amplitude |
| `fullScaleSamples` | Number of samples exactly equal to `-1` or `+1`. | Samples |
| `boundaryStep` | First sample minus last sample in the range. | Signed normalized linear amplitude |
| `maximumAdjacentStep` | Largest absolute difference between neighboring samples within the range. | Normalized linear amplitude |
| `maximumAdjacentStepFrame` | Frame index of the later sample in that largest internal step; `null` for a one-frame range. | Frames |

`boundaryStep` compares the two endpoint samples; it is not a perceptual loop
seam score. `maximumAdjacentStep` describes the largest internal sample change
and is reported separately so a zero endpoint difference cannot hide a larger
internal transition. Neither measurement establishes that a loop will sound
seamless or defective.

`samplePeak` is not true peak, and `rms` is not integrated loudness (LUFS).
Exact full-scale samples are counted as observations, not classified as
clipping. The algorithms do not set quality thresholds or produce warning
scores.

## Thresholded quiet spans: `all-channels-quiet-v1`

`findQuietSpans` returns contiguous spans only while every channel's absolute
sample value is at or below the caller-provided `maximumAmplitude`. A span must
contain at least the caller-provided `minimumDurationMs`; that duration is
rounded up to a whole number of frames. Span boundaries are half-open frame
ranges, and each result's `peak` is the highest absolute sample across all
channels in the span.

The threshold and duration are part of the result, along with the analyzed
range and sample rate. Quiet spans are measurements under those explicit
options, not a judgment that silence, pauses, or quiet ambience are defects.
The WAV report defaults to a maximum linear amplitude of 0.001 and a minimum
duration of 100 ms; both options can be changed before running checks. It
shows the effective duration rounded up to frames, paginates matching spans,
and can seek to each span's first frame without starting playback.

A deterministic unit fixture covers low-level ambience: a 0.01-amplitude
(-40 dBFS) tone is measured to within 1e-6 of its expected peak and RMS. It
produces no quiet spans at the default 0.001 threshold and is reported as quiet
only when the user raises the threshold above its level.

## Integrated loudness: `bs1770-4-integrated-v1`

`measureIntegratedLoudness` implements ITU-R BS.1770-4 gated integrated
loudness for mono or stereo PCM over the same half-open frame range. The in-app
report runs it on every audio check, over the selected range, and shows the
value in LUFS with the gate and block counts, or the reason it is unavailable.
It is saved with the report and included in export provenance only when the
saved report is selected. Reports saved before loudness was added load with
`loudness: null` and ask the user to run checks again.

- **Filter:** the BS.1770-4 K-weighting pre-filter and RLB high-pass, derived
  for the source sample rate with the bilinear transform. At 48 kHz they equal
  the Recommendation's tabulated coefficients. Filters start from silence at
  the range's first frame.
- **Channels:** each channel has weight 1.0, so a mono 0 dBFS 1 kHz sine
  measures about -3.01 LUFS. More than two channels are reported as
  `unsupported-channel-count`, because WAV channel order alone does not
  identify surround channels or LFE.
- **Gating:** 400 ms blocks with 75% overlap (a 100 ms step rounded to whole
  frames; the block is four steps). Blocks at or below the -70 LUFS absolute
  gate are dropped, then blocks at or below the relative gate (the mean of the
  remaining blocks minus 10 LU). Frames after the last full step are not used.
- **Result:** `integratedLufs` in LUFS (equivalent to LKFS) with the relative
  gate, block timing and block counts. When no value can be measured it is
  `null` with an `unavailableReason`: range shorter than one 400 ms block,
  every block below the absolute gate, more than two channels, or a sample
  rate below 8 kHz.

Unit tests reproduce EBU Tech 3341 cases 1 to 5 (stereo 1 kHz sines, including
both gates and level changes) within the specification's 0.1 LU tolerance, a
44.1 kHz sine, a mono sine and a sub-range. During development, three noise
and tone mixes at 48, 44.1 and 32 kHz agreed with pyloudnorm 0.1's exact
(`DeMan`) K-weighting to four decimal places. Integrated loudness is a
technical measurement, not a delivery target or a judgment of mix quality;
the code sets no loudness target. Short-term and momentary loudness, loudness
range (LRA) and true peak are not implemented.

## Not implemented

The in-app report is available only for generated WAV takes; FLAC, padded or
non-PCM/float WAVE_FORMAT_EXTENSIBLE, and non-WAV audio are not decoded by this path. Saved
reports are associated with the take's SHA-256 source hash and explicit options
(range, quiet threshold, quiet minimum duration). Export includes a saved report
only when explicitly selected by the user; otherwise provenance contains no
audio-check report. Saving checks rejects audio that changed after it was read;
loading or exporting a report rejects a source hash mismatch. Export writes the
same byte snapshot that was checked against the report. The selected range is used for analysis only; it does not
change the take's playback loop setting. The functions do not measure true peak
and do not determine artistic or perceptual quality.
