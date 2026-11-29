/**
 * Wonderdive 24 kHz 16-bit mono PCM AudioWorkletProcessor (`pcm-processor`).
 *
 * Captures microphone Float32 frames from Web Audio at ANY hardware/context sample
 * rate (Safari 44.1 / 48 kHz, Firefox native OS rate, Chrome 44.1 / 48 kHz, or
 * 16 kHz Bluetooth headset profile), downmixes multi-channel input to mono,
 * resamples cleanly to 24,000 Hz, and emits 1,920-sample (80 ms) signed 16-bit
 * little-endian PCM chunks expected by Gradium STT (`input_format: "pcm"`).
 */

(() => {
  const TARGET_SAMPLE_RATE = 24000;
  const FRAME_SAMPLES = 1920; // 80 ms @ 24 kHz

  const WorkletBase =
    typeof globalThis.AudioWorkletProcessor === "function"
      ? globalThis.AudioWorkletProcessor
      : class FallbackAudioWorkletProcessor {
          constructor() {
            this.port = {
              postMessage() {},
              onmessage: null,
            };
          }
        };

  function clampFloatToInt16(sample) {
    const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
    return clamped < 0
      ? Math.max(-32768, Math.round(clamped * 32768))
      : Math.min(32767, Math.round(clamped * 32767));
  }

  class PcmWorkletProcessor extends WorkletBase {
    constructor(options) {
      super();
      const opts = (options && options.processorOptions) || {};
      this._configuredInputRate =
        typeof opts.inputSampleRate === "number" && opts.inputSampleRate > 0
          ? opts.inputSampleRate
          : 0;
      this._frame = new Int16Array(FRAME_SAMPLES);
      this._offset = 0;
      this._sumSquares = 0;
      this._stopped = false;
      this._activeInputRate = 0;

      // Anti-aliased fractional box-averaging state for downsampling (e.g. 48k / 44.1k -> 24k)
      this._downPhase = 0;
      this._downAcc = 0;

      // Linear interpolation state for upsampling (e.g. 16k / 8k -> 24k)
      this._upPhase = 0;
      this._prevSample = 0;
      this._hasPrevSample = false;

      if (this.port) {
        this.port.onmessage = (event) => {
          const data = event && event.data;
          if (!data || typeof data.type !== "string") return;
          if (data.type === "flush") {
            this._flushTail();
          } else if (data.type === "stop") {
            this._flushTail();
            this._stopped = true;
          }
        };
      }
    }

    _resolveInputSampleRate() {
      if (
        typeof globalThis.sampleRate === "number" &&
        globalThis.sampleRate > 0
      ) {
        return globalThis.sampleRate;
      }
      if (this._configuredInputRate > 0) {
        return this._configuredInputRate;
      }
      return TARGET_SAMPLE_RATE;
    }

    _pushSample24k(sample, inputSampleRate) {
      const safeSample = Number.isFinite(sample) ? sample : 0;
      const clamped = safeSample < -1 ? -1 : safeSample > 1 ? 1 : safeSample;
      this._frame[this._offset] = clampFloatToInt16(clamped);
      this._sumSquares += clamped * clamped;
      this._offset += 1;

      if (this._offset >= FRAME_SAMPLES) {
        const rms = Math.sqrt(this._sumSquares / FRAME_SAMPLES);
        const outBuffer = this._frame.buffer;
        this.port.postMessage(
          {
            type: "pcm",
            pcm: outBuffer,
            samples: FRAME_SAMPLES,
            sampleRate: TARGET_SAMPLE_RATE,
            inputSampleRate,
            rms,
            final: false,
          },
          [outBuffer]
        );
        this._frame = new Int16Array(FRAME_SAMPLES);
        this._offset = 0;
        this._sumSquares = 0;
      }
    }

    _flushTail() {
      if (this._offset <= 0) return;
      const count = this._offset;
      const tail = this._frame.slice(0, count);
      const rms = Math.sqrt(this._sumSquares / count);
      this.port.postMessage(
        {
          type: "pcm",
          pcm: tail.buffer,
          samples: count,
          sampleRate: TARGET_SAMPLE_RATE,
          inputSampleRate:
            this._activeInputRate || this._resolveInputSampleRate(),
          rms,
          final: true,
        },
        [tail.buffer]
      );
      this._frame = new Int16Array(FRAME_SAMPLES);
      this._offset = 0;
      this._sumSquares = 0;
    }

    process(inputs) {
      if (this._stopped) {
        return false;
      }

      const input = inputs && inputs[0];
      if (!input || input.length === 0 || !input[0] || input[0].length === 0) {
        return true;
      }

      const channelCount = input.length;
      const blockLength = input[0].length;
      const inRate = this._resolveInputSampleRate();
      this._activeInputRate = inRate;

      for (let i = 0; i < blockLength; i += 1) {
        let mono = input[0][i] || 0;
        if (channelCount > 1) {
          let sum = mono;
          for (let ch = 1; ch < channelCount; ch += 1) {
            sum += input[ch][i] || 0;
          }
          mono = sum / channelCount;
        }

        if (inRate === TARGET_SAMPLE_RATE) {
          this._pushSample24k(mono, inRate);
        } else if (inRate > TARGET_SAMPLE_RATE) {
          // Fractional box-averaging downsampler (44.1 kHz, 48 kHz, 96 kHz -> 24 kHz)
          const ratio = inRate / TARGET_SAMPLE_RATE;
          const remaining = Math.max(0, ratio - this._downPhase);
          if (remaining > 1) {
            this._downAcc += mono;
            this._downPhase += 1;
          } else {
            this._downAcc += mono * remaining;
            this._pushSample24k(this._downAcc / ratio, inRate);
            const leftover = Math.max(0, 1 - remaining);
            this._downAcc = mono * leftover;
            this._downPhase = leftover;
          }
        } else {
          // Linear interpolation upsampler (< 24 kHz, e.g. 16 kHz / 8 kHz Bluetooth headset)
          const step = inRate / TARGET_SAMPLE_RATE;
          if (!this._hasPrevSample) {
            this._prevSample = mono;
            this._hasPrevSample = true;
            this._pushSample24k(mono, inRate);
            this._upPhase = step;
            continue;
          }
          while (this._upPhase <= 1) {
            const interp =
              this._prevSample + (mono - this._prevSample) * this._upPhase;
            this._pushSample24k(interp, inRate);
            this._upPhase += step;
          }
          this._upPhase -= 1;
          this._prevSample = mono;
        }
      }

      return true;
    }
  }

  if (typeof globalThis.registerProcessor === "function") {
    try {
      globalThis.registerProcessor("pcm-processor", PcmWorkletProcessor);
    } catch {
      // Processor already registered on this AudioWorkletGlobalScope
    }
  }
})();
