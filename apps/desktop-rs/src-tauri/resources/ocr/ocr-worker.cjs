// Persistent JSON-lines OCR worker. One PaddleOCR session per process;
// Rust's SubtitleOcrPool owns several of these workers.
const readline = require('node:readline')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createRequire } = require('node:module')

let enginePromise = null
function loadEngine() {
  enginePromise ??= (async () => {
    const directory = process.env.MYLIKE_OCR_MODEL_DIR
    if (!directory) throw new Error('MYLIKE_OCR_MODEL_DIR is required')
    const models = {
      detectionPath: path.join(directory, 'ch_PP-OCRv4_det_infer.onnx'),
      recognitionPath: path.join(directory, 'ch_PP-OCRv4_rec_infer.onnx'),
      dictionaryPath: path.join(directory, 'ppocr_keys_v1.txt')
    }
    for (const model of Object.values(models)) {
      if (!fs.statSync(model).isFile()) throw new Error(`missing OCR model: ${model}`)
    }
    let module
    if (process.env.MYLIKE_OCR_NODE_MODULES) {
      const modules = process.env.MYLIKE_OCR_NODE_MODULES
      module = await import(pathToFileURL(path.join(modules, '@gutenye/ocr-node/build/index.js')).href)
    } else {
      module = await import('@gutenye/ocr-node')
    }
    const configured = Number(process.env.MYLIKE_OCR_INTRA_THREADS || 1)
    const intraOpNumThreads = Number.isInteger(configured) && configured > 0 ? configured : 1
    return module.default.create({ models, onnxOptions: { intraOpNumThreads, interOpNumThreads: 1 } })
  })()
  return enginePromise
}

loadEngine().then(() => {
  process.stdout.write(JSON.stringify({ ready: true }) + '\n')
}).catch((error) => {
  process.stdout.write(JSON.stringify({ ready: false, error: String(error && error.message ? error.message : error) }) + '\n')
  process.exitCode = 1
})

const lines = readline.createInterface({ input: process.stdin })
let queue = Promise.resolve()
lines.on('line', (line) => {
  queue = queue.then(async () => {
    let request
    try { request = JSON.parse(line) } catch { return }
    try {
      const engine = await loadEngine()
      const result = await engine.detect(request.frame)
      const blocks = result.texts.map((entry) => {
        const xs = entry.box.map(([x]) => x)
        const ys = entry.box.map(([, y]) => y)
        return {
          text: entry.text,
          confidence: entry.mean,
          bbox: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }
        }
      })
      process.stdout.write(JSON.stringify({ id: request.id, blocks }) + '\n')
    } catch (error) {
      process.stdout.write(JSON.stringify({ id: request.id, error: String(error && error.message ? error.message : error) }) + '\n')
    }
  })
})
