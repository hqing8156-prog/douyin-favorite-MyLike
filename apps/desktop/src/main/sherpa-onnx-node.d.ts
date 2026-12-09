declare module 'sherpa-onnx-node' {
  export interface Waveform {
    samples: Float32Array
    sampleRate: number
  }

  export interface OfflineStream {
    acceptWaveform(waveform: Waveform): void
  }

  export interface OfflineRecognizerResult {
    text: string
  }

  export interface OfflineRecognizerConfig {
    featConfig: {
      sampleRate: number
      featureDim: number
    }
    modelConfig: {
      senseVoice: {
        model: string
        language: string
        useInverseTextNormalization: number
      }
      tokens: string
      numThreads: number
      provider: string
    }
  }

  export class OfflineRecognizer {
    static createAsync(config: OfflineRecognizerConfig): Promise<OfflineRecognizer>
    createStream(): OfflineStream
    decodeAsync(stream: OfflineStream): Promise<OfflineRecognizerResult>
  }

  export function readWave(fileName: string): Waveform
}
