// Optional Node sidecar for the Rust subtitle OCR pool.
// Usage: node ocr-cli.cjs <frame.jpg>
// Environment:
//   MYLIKE_OCR_MODEL_DIR       directory containing the three PP-OCRv4 files
//   MYLIKE_OCR_NODE_MODULES    optional node_modules directory (development)
// stdout is always one JSON value: {"blocks":[{text,confidence,bbox}]}.
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

async function resolveOcrModule() {
  if (process.env.MYLIKE_OCR_NODE_MODULES) {
    const entry = path.join(process.env.MYLIKE_OCR_NODE_MODULES, '@gutenye/ocr-node/build/index.js')
    return import(pathToFileURL(entry).href)
  }
  return import('@gutenye/ocr-node')
}

async function main() {
  const frame = process.argv[2]
  if (!frame || !fs.existsSync(frame)) throw new Error('usage: node ocr-cli.cjs <frame.jpg>')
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
  if (process.env.MYLIKE_OCR_DEBUG_DIR) {
    fs.mkdirSync(process.env.MYLIKE_OCR_DEBUG_DIR, { recursive: true })
    fs.copyFileSync(frame, path.join(process.env.MYLIKE_OCR_DEBUG_DIR, `${Date.now()}-${process.pid}.jpg`))
  }
  const Ocr = (await resolveOcrModule()).default
  const engine = await Ocr.create({
    models,
    onnxOptions: { intraOpNumThreads: 1, interOpNumThreads: 1 }
  })
  // ONNX/native dependencies occasionally write diagnostics to stdout. Keep the
  // stdout contract machine-readable and route those diagnostics to stderr.
  const originalWrite = process.stdout.write
  process.stdout.write = function (chunk, encoding, callback) {
    const done = typeof encoding === 'function' ? encoding : callback
    return process.stderr.write(chunk, typeof encoding === 'string' ? encoding : undefined, done)
  }
  let result
  try {
    result = await engine.detect(frame)
  } finally {
    process.stdout.write = originalWrite
  }
  const blocks = result.texts.map((line) => {
    const xs = line.box.map(([x]) => x)
    const ys = line.box.map(([, y]) => y)
    return {
      text: line.text,
      confidence: line.mean,
      bbox: {
        x0: Math.min(...xs),
        y0: Math.min(...ys),
        x1: Math.max(...xs),
        y1: Math.max(...ys)
      }
    }
  })
  originalWrite.call(process.stdout, JSON.stringify({ blocks }) + '\n')
}

main().catch((error) => {
  process.stderr.write(`[mylike-ocr] ${error && error.stack ? error.stack : String(error)}\n`)
  process.exitCode = 1
})
