// Fast bounded diagnostic: one media download, one ffmpeg frame pass, one
// persistent OCR engine, one SenseVoice process. This intentionally bypasses
// the production per-window orchestrator to diagnose long-video latency.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const [urlFile, outputDir, seconds = '180'] = process.argv.slice(2)
if (!urlFile || !outputDir) throw new Error('usage: node transcribe-clip.mjs <url-file> <output-dir> [seconds]')
const limit = Number(seconds)
if (!Number.isFinite(limit) || limit <= 0) throw new Error('seconds must be positive')
const url = readFileSync(urlFile, 'utf8').trim()
const modelDir = process.env.MYLIKE_OCR_MODEL_DIR
const modules = process.env.MYLIKE_OCR_NODE_MODULES
const sherpa = process.env.MYLIKE_SHERPA_ONNX_BINARY
const senseVoice = process.env.MYLIKE_SENSE_VOICE_MODEL_DIR
if (!modelDir || !modules || !sherpa || !senseVoice) throw new Error('OCR/SenseVoice environment is incomplete')
const requireFromOcr = createRequire(join(modules, '_mylike_proxy.cjs'))
const sharp = requireFromOcr('sharp')
mkdirSync(outputDir, { recursive: true })
const framesDir = join(outputDir, 'frames')
mkdirSync(framesDir, { recursive: true })
const clip = join(outputDir, 'clip.mp4')
const audio = join(outputDir, 'audio.wav')
const started = Date.now()
const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`
const log = (message) => console.error(`[clip ${elapsed()}] ${message}`)

function run(program, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = Buffer.alloc(0)
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout = Buffer.concat([stdout, chunk]) })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${program} exited ${code}: ${stderr.slice(-2000)}`)))
  })
}

const network = [
  '-user_agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  '-headers', 'Referer: https://www.douyin.com/\r\n',
  '-rw_timeout', '20000000'
]
log('downloading bounded clip and extracting local frames/audio')
await Promise.all([
  run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...network, '-i', url, '-t', String(limit), '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', clip]),
  run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...network, '-i', url, '-t', String(limit), '-vf', "fps=1,crop=iw:ih*0.4:0:ih*0.6,scale=w='min(960,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease,setsar=1", '-q:v', '3', join(framesDir, '%04d.jpg')]),
  run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...network, '-i', url, '-t', String(limit), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', audio])
])
log('local media ready; loading OCR once')
const Ocr = (await import(pathToFileURL(join(modules, '@gutenye/ocr-node/build/index.js')).href)).default
const engine = await Ocr.create({
  models: {
    detectionPath: join(modelDir, 'ch_PP-OCRv4_det_infer.onnx'),
    recognitionPath: join(modelDir, 'ch_PP-OCRv4_rec_infer.onnx'),
    dictionaryPath: join(modelDir, 'ppocr_keys_v1.txt')
  },
  onnxOptions: { intraOpNumThreads: 2, interOpNumThreads: 1 }
})
const files = readdirSync(framesDir).filter((name) => name.endsWith('.jpg')).sort()
const cues = []
let previous = null
let lastOcr = -5
let ocrCalls = 0
for (let index = 0; index < files.length; index++) {
  const file = join(framesDir, files[index])
  const signature = await sharp(file).greyscale().resize(320, 96, { fit: 'fill' }).threshold(200).raw().toBuffer()
  let changed = true
  if (previous && previous.length === signature.length) {
    const cells = previous.reduce((count, value, i) => count + ((value > 0) !== (signature[i] > 0) ? 1 : 0), 0)
    changed = cells / signature.length > 0.003
  }
  previous = signature
  if (!changed && index - lastOcr < 5) continue
  lastOcr = index
  ocrCalls++
  const result = await engine.detect(file)
  for (const line of result.texts) {
    const xs = line.box.map(([x]) => x)
    const ys = line.box.map(([, y]) => y)
    const y0 = Math.min(...ys)
    const y1 = Math.max(...ys)
    const center = (y0 + y1) / 2 / result.resizedImageHeight
    const height = (y1 - y0) / result.resizedImageHeight
    if (center < 0.55 || center > 0.95 || height < 0.012 || height > 0.3) continue
    const text = line.text.trim()
    if (text.length < 4) continue
    if (/^[A-Z]{4,}$/.test(text.replace(/\s+/g, ''))) continue // channel watermark
    if (text === 'Host主持人' || text === '语言即世界工作室 出品') continue
    const prior = cues.at(-1)
    if (prior && prior.text === text && index - prior.frame < 3) continue
    cues.push({ frame: index, timeSeconds: index, text, confidence: line.mean, centerY: center, heightRatio: height })
  }
  if (index % 20 === 0) log(`OCR ${index}/${files.length}, calls=${ocrCalls}, cues=${cues.length}`)
}
log(`OCR complete: ${ocrCalls} calls, ${cues.length} cues; running SenseVoice once`)
const speech = await run(sherpa, [
  `--sense-voice-model=${join(senseVoice, 'model.int8.onnx')}`,
  '--sense-voice-language=auto',
  '--sense-voice-use-itn=1',
  `--tokens=${join(senseVoice, 'tokens.txt')}`,
  '--num-threads=2',
  audio
])
const speechText = speech.stdout.toString('utf8').split(/\r?\n/).flatMap((line) => {
  if (!line.trim().startsWith('{')) return []
  try { const value = JSON.parse(line); return typeof value.text === 'string' && value.text.trim() ? [value.text.trim()] : [] } catch { return [] }
}).join('\n')
const result = {
  workId: '7638506200040099098',
  requestedSeconds: limit,
  frames: files.length,
  ocrCalls,
  cues,
  speechText,
  elapsedMs: Date.now() - started
}
writeFileSync(join(outputDir, 'result.json'), JSON.stringify(result, null, 2))
writeFileSync(join(outputDir, 'subtitles.txt'), cues.map((cue) => `[${new Date(cue.timeSeconds * 1000).toISOString().slice(14, 19)}] ${cue.text}`).join('\n'))
writeFileSync(join(outputDir, 'speech.txt'), speechText)
log(`done: ${cues.length} subtitle cues, speech ${speechText.length} chars`)
