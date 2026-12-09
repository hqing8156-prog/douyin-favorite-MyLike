import { expect, it } from 'vitest'
import {
  buildStreamingTranscript,
  decodePcm16,
  mergeOverlappingTranscripts,
  parseWebVtt,
  reconcileSubtitleCues,
  selectSubtitleOcrText,
  splitTranscriptSentences
} from '../../src/shared/transcription'

const speech = (text: string, startSeconds = 0) => ({ startSeconds, text })

it('decodes little-endian PCM16 samples into normalized audio', () => {
  expect(Array.from(decodePcm16(Uint8Array.from([0, 128, 0, 0, 0, 64])))).toEqual([-1, 0, 0.5])
})

it('splits SenseVoice text into readable sentences without breaking decimals or quotes', () => {
  expect(
    splitTranscriptSentences('第一句。第二句！第三句？比例是 3.14。\n他说：“你好。”然后……再见。')
  ).toEqual(['第一句。', '第二句！', '第三句？', '比例是 3.14。', '他说：“你好。”', '然后……', '再见。'])
})

it('returns no segments for empty transcripts', () => {
  expect(splitTranscriptSentences(' \r\n ')).toEqual([])
})

it('extracts readable text from WebVTT subtitle cues', () => {
  expect(
    parseWebVtt(
      '\uFEFFWEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\n<c.yellow>你好 &amp; 欢迎</c>\n\n00:00:01.000 --> 00:00:02.000\n第二行\n字幕'
    )
  ).toBe('你好 & 欢迎\n第二行 字幕')
})

it('keeps only large, confident Chinese text in the centered subtitle area', () => {
  expect(
    selectSubtitleOcrText(
      [
        { text: '这', confidence: 12, bbox: { x0: 300, y0: 760, x1: 340, y1: 800 } },
        { text: '几', confidence: 90, bbox: { x0: 342, y0: 761, x1: 380, y1: 801 } },
        { text: '天呢', confidence: 40, bbox: { x0: 382, y0: 759, x1: 500, y1: 800 } },
        { text: '评论区内容', confidence: 95, bbox: { x0: 10, y0: 900, x1: 200, y1: 940 } },
        { text: '片头标题', confidence: 95, bbox: { x0: 300, y0: 100, x1: 500, y1: 140 } },
        { text: '通知正文', confidence: 95, bbox: { x0: 300, y0: 810, x1: 500, y1: 828 } }
      ],
      720,
      1000
    )
  ).toBe('这几天呢')
})

it('keeps speech text when an OCR cue contains recognition errors', () => {
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 0, text: '我还得用这些马。bug的app' }],
      [speech('我还得用这些满是bug的app')]
    )
  ).toBe('我还得用这些满是bug的app')
})

it('uses a matching timed subtitle cue to correct a speech homophone', () => {
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 29, text: '你还回来吃饭吗' }],
      [speech('我们先来点开胃小菜。你看看这个光标，你还会来吃饭吗？', 22)]
    )
  ).toBe('我们先来点开胃小菜。你看看这个光标，你还回来吃饭吗？')
})

it('uses SenseVoice instead of unrelated OCR text', () => {
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 0, text: '头上戴的啥啊' }],
      [speech('大家好，我是一个做测试的。这几天我感觉自己的职业信仰在逐渐天塌。')]
    )
  ).toBe('大家好，我是一个做测试的。这几天我感觉自己的职业信仰在逐渐天塌。')
})

it('keeps the fuller OCR cue when the same subtitle is read as partial text', () => {
  expect(
    reconcileSubtitleCues(
      [
        { timeSeconds: 0, text: '二个做测试的' },
        { timeSeconds: 1, text: '大家好我是一个做测试的' }
      ],
      [speech('大家好我是一个做测试的。')]
    )
  ).toBe('大家好我是一个做测试的')
})

it('uses SenseVoice when OCR cues do not correspond to their audio chunk', () => {
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 30, text: '这是另一个时间段的字幕' }],
      [speech('这是这一段的语音识别结果')]
    )
  ).toBe('这是这一段的语音识别结果')
})

it('keeps the complete speech chunk instead of replacing it with partial and incorrect OCR cues', () => {
  expect(
    reconcileSubtitleCues(
      [
        { timeSeconds: 0, text: '这里是我的邮箱号的一条牛啊' },
        { timeSeconds: 1, text: '请求异常' }
      ],
      [speech('这里是我的蝴蝶号的一条通知啊，经典白屏请求异常。')]
    )
  ).toBe('这里是我的蝴蝶号的一条通知啊，经典白屏请求异常。')
})

it('keeps the provided list-interface wording instead of partial OCR fragments', () => {
  expect(
    reconcileSubtitleCues(
      [
        { timeSeconds: 0, text: '巡几个地方的jiist都加载不出来' },
        { timeSeconds: 1, text: '地方的[list字加载不出洲' }
      ],
      [
        speech(
          '然后是今天周一的早上，这个理财的APP的list接口应该是全贵了，可用性应该直接跌零了，好几个地方的list都加载不出来。'
        )
      ]
    )
  ).toBe(
    '然后是今天周一的早上，这个理财的APP的list接口应该是全贵了，可用性应该直接跌零了，好几个地方的list都加载不出来。'
  )
})

it('aligns OCR cues to audio time when the video and audio streams start at different times', () => {
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 28.5, text: '字幕内容对应第一段语音' }],
      [speech('字幕内容，对应第一段语音。'), speech('这是第二段声音完全不同', 27)],
      0,
      2
    )
  ).toBe('字幕内容对应第一段语音\n这是第二段声音完全不同')
})

it('removes exact text repeated across overlapping speech chunks', () => {
  expect(
    mergeOverlappingTranscripts([
      '前文我们先来点开胃小菜，这里是我要复制全文',
      '我们先来点开胃小菜，这里是我要复制全文啊，你看看这个光标'
    ])
  ).toBe('前文我们先来点开胃小菜，这里是我要复制全文啊，你看看这个光标')
})

it('replaces near-matching overlap when recognition differs at the window boundary', () => {
  expect(
    mergeOverlappingTranscripts([
      '我们先来点开胃小菜，这里是我要复制全文啊，你看看这个光标，你要。',
      '全文啊，你看看这个光标，你还会来吃饭吗？'
    ])
  ).toBe('我们先来点开胃小菜，这里是我要复制全文啊，你看看这个光标，你还会来吃饭吗？')
})

it('joins a short exact overlap split at a speech-window boundary', () => {
  expect(mergeOverlappingTranscripts(['但是作为一个质量工作。', '质量工作者，我白天给我的研发提bug'])).toBe(
    '但是作为一个质量工作者，我白天给我的研发提bug'
  )
})

it('shows provisional speech previews until finalized audio covers them', () => {
  const previews = [speech('临时识别内容。', 0), speech('继续转写内容。', 10)]
  expect(buildStreamingTranscript([], previews, 0)).toBe('临时识别内容。\n继续转写内容。')
  expect(buildStreamingTranscript([speech('完整识别结果。')], previews, 30)).toBe('完整识别结果。')
  expect(buildStreamingTranscript([speech('完整识别结果。')], [speech('后续预览内容。', 30)], 30)).toBe(
    '完整识别结果。\n后续预览内容。'
  )
})
