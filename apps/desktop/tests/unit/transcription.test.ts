import { expect, it } from 'vitest'
import {
  decodePcm16,
  parseWebVtt,
  parseWebVttCues,
  splitTranscriptSentences
} from '../../src/shared/transcription'
import {
  appendTranscriptText,
  mergeOverlappingTranscripts,
  mergeTranscriptTimeline,
  reconcileSubtitleCues,
  reconcileSubtitleCuesTimed,
  selectSubtitleOcrLine,
  selectSubtitleOcrText,
  SUBTITLE_BAND_MAX_CENTER_Y,
  SUBTITLE_BAND_MIN_CENTER_Y
} from '../../src/shared/transcription-reconcile'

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

it('keeps each WebVTT cue start time for seekable transcripts', () => {
  expect(
    parseWebVttCues(
      'WEBVTT\n\n00:00:01.500 --> 00:00:03.000\n<c.yellow>你好</c>\n\n01:02:03.250 --> 01:02:04.000\n第二行'
    )
  ).toEqual([
    { timeSeconds: 1.5, text: '你好' },
    { timeSeconds: 3723.25, text: '第二行' }
  ])
})

it('places reconciled sentences on the video timeline', () => {
  const result = reconcileSubtitleCuesTimed([], [speech('第一句。第二句。'), speech('第三句。', 22)])
  expect(result.text).toBe('第一句。第二句。\n第三句。')
  expect(result.segments).toEqual([
    { timeSeconds: 0, text: '第一句。' },
    { timeSeconds: 15, text: '第二句。' },
    { timeSeconds: 22, text: '第三句。' }
  ])
})

it('converts speech window times to the video timeline', () => {
  expect(
    reconcileSubtitleCuesTimed([], [{ ...speech('第一句。', 2), durationSeconds: 10 }], 5, 9).segments
  ).toEqual([{ timeSeconds: 6, text: '第一句。' }])
})

it('builds seekable lines from live preview windows', () => {
  const timeline = mergeTranscriptTimeline(
    [
      { startSeconds: 0, durationSeconds: 10, text: '第一句。' },
      { startSeconds: 10, durationSeconds: 10, text: '第二句。第三句。' }
    ],
    0,
    0,
    { minimumOverlap: 4 }
  )
  expect(timeline.text).toBe('第一句。\n第二句。第三句。')
  expect(timeline.segments).toEqual([
    { timeSeconds: 0, text: '第一句。' },
    { timeSeconds: 10, text: '第二句。' },
    { timeSeconds: 15, text: '第三句。' }
  ])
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

it('prefers subtitle characters over speech homophones', () => {
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 0, text: '在这个叫王林的男人面前，资本巨鳄' }],
      [speech('在这个叫亡林的男人面前，资本巨恶')]
    )
  ).toBe('在这个叫王林的男人面前，资本巨鳄')
})

it('uses the clear subtitle line to replace a speech mishearing', () => {
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 0, text: '空盆变蛇只是零门槛的获客噱头' }],
      [speech('轰盆变舌只是零门槛的霍克噱头')]
    )
  ).toBe('空盆变蛇只是零门槛的获客噱头')
})

it('keeps speech when the OCR line is unreadable', () => {
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 0, text: '只县区站习放天' }],
      [speech('轰盆变舌只是零门槛的霍克噱头')]
    )
  ).toBe('轰盆变舌只是零门槛的霍克噱头')
})

it('fills characters the subtitle OCR missed from the speech', () => {
  expect(
    reconcileSubtitleCues(
      [
        {
          timeSeconds: 0,
          text: '空盆变蛇只是零门槛的获客头',
          confidence: 0.97,
          source: 'guten'
        }
      ],
      [speech('轰盆变舌只是零门槛的霍克噱头')]
    )
  ).toBe('空盆变蛇只是零门槛的获客噱头')
})

it('keeps the more confident reading when two OCR engines see the same line', () => {
  expect(
    reconcileSubtitleCues(
      [
        {
          timeSeconds: 10,
          text: '轰盆变蛇只是零门槛的霍克噱头',
          confidence: 0.45,
          source: 'tesseract'
        },
        {
          timeSeconds: 10.5,
          text: '空盆变蛇只是零门槛的获客噱头',
          confidence: 0.97,
          source: 'guten'
        }
      ],
      [speech('轰盆变蛇只是零门槛的霍克噱头')]
    )
  ).toBe('空盆变蛇只是零门槛的获客噱头')
})

it('keeps the spoken word when the subtitle OCR is a shape error', () => {
  const cases: [string, string][] = [
    ['别以为这是拙劣的江湖杂耍', '别以为这是拙劣的江湖杂要'],
    ['今天让我们撕开神龛伪装彻底起底', '今天让我们撕开神复伪装彻底起底'],
    ['7岁离家上峨眉山拜师学艺', '七罗离家上峨眉山拜师学艺'],
    ['只存在于他自己的讲述中', '只存在于他自已的讲述中'],
    ['穿着洗得发白的囚服', '穿着洗得发白的因服']
  ]
  for (const [spoken, cue] of cases) {
    expect(
      reconcileSubtitleCues(
        [{ timeSeconds: 0, text: cue, confidence: 0.97, source: 'guten' }],
        [speech(spoken)]
      )
    ).toBe(spoken)
  }
})

it('keeps the subtitle reading for names and confusable finals', () => {
  const cases: [string, string, string][] = [
    ['在这个叫王灵的男人面前', '在这个叫王林的男人面前', '在这个叫王林的男人面前'],
    ['更让人头皮发麻的是他的座上兵', '更让人头皮发麻的是他的座上宾', '更让人头皮发麻的是他的座上宾'],
    ['邹勇第一次走进无溪王府', '邹勇第一次走进芦溪王府', '邹勇第一次走进芦溪王府'],
    ['压在了亡命毒的屠刀上', '压在了亡命徒的屠刀上', '压在了亡命徒的屠刀上']
  ]
  for (const [spoken, cue, expected] of cases) {
    expect(
      reconcileSubtitleCues(
        [{ timeSeconds: 0, text: cue, confidence: 0.97, source: 'guten' }],
        [speech(spoken)]
      )
    ).toBe(expected)
  }
})

it('does not take a shape error from the boundary half of a subtitle', () => {
  expect(
    reconcileSubtitleCues(
      [
        {
          timeSeconds: 0.5,
          text: '我是阿祖今天让我们撕开神复伪装',
          confidence: 0.97,
          source: 'guten'
        }
      ],
      [speech('撕开神龛，伪装彻底起底这场', 0)]
    )
  ).toBe('撕开神龛，伪装彻底起底这场')
})

it('uses the audio to break a tie between two OCR readings of one line', () => {
  // Real frames: 叱 (0.9122) then 此 (0.9197). The confidence gap is OCR
  // jitter, and picking the later frame alone would print 此咤风云.
  expect(
    reconcileSubtitleCues(
      [
        { timeSeconds: 6, text: '叱咤风云的资本巨鳄', confidence: 0.9122, source: 'guten' },
        { timeSeconds: 8, text: '此咤风云的资本巨鳄', confidence: 0.9197, source: 'guten' }
      ],
      [speech('在这个叫王林的男人面前，叱咤风云的资本巨鳄和手握重权的高官')]
    )
  ).toBe('在这个叫王林的男人面前，叱咤风云的资本巨鳄和手握重权的高官')
})

it('restores punctuation inside the corrected subtitle span', () => {
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 0, text: '我是阿祖今天让我们撕开神龛伪装', confidence: 0.97, source: 'guten' }],
      [speech('我是阿祖，今天让我们撕开神堪伪装。')]
    )
  ).toBe('我是阿祖，今天让我们撕开神龛伪装。')
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 0, text: '我是阿祖今天让我们撕开神龛伪装', confidence: 0.97, source: 'guten' }],
      [speech('我是阿祖，今天让我们撕开神龛伪装。')]
    )
  ).toBe('我是阿祖，今天让我们撕开神龛伪装。')
})

it('selects a large subtitle line from a cropped subtitle band', () => {
  expect(
    selectSubtitleOcrText(
      [{ text: '空盆变蛇只是零门槛的获客头', confidence: 98, bbox: { x0: 333, y0: 252, x1: 949, y1: 300 } }],
      1280,
      384,
      {
        minimumHeightRatio: 0.012,
        minimumCenterY: SUBTITLE_BAND_MIN_CENTER_Y,
        maximumCenterY: SUBTITLE_BAND_MAX_CENTER_Y,
        maximumHeightRatio: 0.3
      }
    )
  ).toBe('空盆变蛇只是零门槛的获客头')
})

it('keeps a subtitle line that sits against the bottom of the band', () => {
  expect(
    selectSubtitleOcrText(
      [{ text: '邹勇第一次走进芦溪王府', confidence: 96, bbox: { x0: 120, y0: 400, x1: 840, y1: 440 } }],
      960,
      480,
      {
        minimumHeightRatio: 0.012,
        minimumCenterY: SUBTITLE_BAND_MIN_CENTER_Y,
        maximumCenterY: SUBTITLE_BAND_MAX_CENTER_Y,
        maximumHeightRatio: 0.3
      }
    )
  ).toBe('邹勇第一次走进芦溪王府')
})

it('assembles a subtitle line from fragments with tight OCR boxes', () => {
  expect(
    selectSubtitleOcrText(
      [
        { text: '衬盆变', confidence: 34, bbox: { x0: 185, y0: 776, x1: 259, y1: 800 } },
        {
          text: '兹只是零门槛的获洛唆头',
          confidence: 53,
          bbox: { x0: 260, y0: 776, x1: 535, y1: 804 }
        }
      ],
      720,
      1280
    )
  ).toBe('衬盆变兹只是零门槛的获洛唆头')
})

it('repairs both halves of a subtitle line split by a speech-window boundary', () => {
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 29, text: '为什么会像中邪一样奉上千万巨资与膝盖' }],
      [speech('前文为什么会向众', 0), speech('洞邪一样奉上千万巨资与膝盖。后文', 22)]
    )
  ).toBe('前文为什么会像中邪一样奉上千万巨资与膝盖。后文')
})

it('drops the guessed period at a window edge instead of starting a new paragraph', () => {
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 29, text: '广东省政协原主席朱明国甚至在机场下跪' }],
      [speech('广东省政协原。', 0), speech('主席朱明国甚至在机场下跪。', 22)]
    )
  ).toBe('广东省政协原主席朱明国甚至在机场下跪。')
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
  ).toBe('大家好我是一个做测试的。')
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
  ).toBe('字幕内容，对应第一段语音。\n这是第二段声音完全不同')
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

it('repairs a short subtitle tail that only reaches the next window', () => {
  // The line was spoken mostly in the first window; the second window starts
  // mid-word, so only three characters of it are left to repair 胡杂耍.
  expect(
    reconcileSubtitleCues(
      [{ timeSeconds: 44, text: '别以为这是拙劣的江湖杂要', confidence: 0.95, source: 'guten' }],
      [
        speech(
          '别以为这是拙劣的江湖杂耍。他本质上是极度暴利的，地下权力杠杆孵化器，空盆变蛇只是零门槛的获客头。',
          22
        ),
        speech(
          '胡杂耍，他本质上是极度暴利的，地下权力杠杆孵化器空盆变蛇只是零门槛的获客头，靠山引荐与批文变现。',
          44
        )
      ]
    )
  ).toContain('拙劣的江湖杂耍')
})

it('appends streaming speech without rewriting text that was already shown', () => {
  const shown = '我们先来点开胃小菜，这里是我要复制全文'
  const appended = appendTranscriptText(shown, '复制全文啊，你看看这个光标')
  expect(appended).toBe('我们先来点开胃小菜，这里是我要复制全文啊，你看看这个光标')
  expect(appended.startsWith(shown)).toBe(true)
})

it('continues the preview line when the next window shares no boundary text', () => {
  expect(appendTranscriptText('临时识别内容。', '继续转写内容。')).toBe('临时识别内容。继续转写内容。')
})

it('ignores empty streaming additions and seeds from empty text', () => {
  expect(appendTranscriptText('', '第一段。')).toBe('第一段。')
  expect(appendTranscriptText('第一段。', '  ')).toBe('第一段。')
})

const printedCue = (
  timeSeconds: number,
  text: string,
  centerY = 0.5,
  extra: Partial<{
    confidence: number
    centerX: number
    heightRatio: number
    source: 'tesseract' | 'guten'
  }> = {}
) => ({
  timeSeconds,
  text,
  confidence: 0.96,
  source: 'guten' as const,
  centerY,
  centerX: 0.5,
  heightRatio: 0.15,
  ...extra
})

const rowSpeech = '今天我们四个人都是算法的工作然后有两个是大模型的我们就感觉最近这两年互联网招聘的影响太大了'
// Five lines that really are in the speech establish where the printed
// dialogue row sits; they are corrected and never inserted.
const rowCues = [
  printedCue(0, '今天我们四个人'),
  printedCue(6, '都是算法的工作'),
  printedCue(12, '然后有两个是大模型的'),
  printedCue(18, '最近这两年互联网'),
  printedCue(24, '互联网招聘的影响')
]

it('reports the printed row of each subtitle line', () => {
  const line = selectSubtitleOcrLine(
    [{ text: '字幕内容', confidence: 95, bbox: { x0: 380, y0: 760, x1: 620, y1: 800 } }],
    1000,
    1000,
    { minimumCenterY: SUBTITLE_BAND_MIN_CENTER_Y, maximumCenterY: SUBTITLE_BAND_MAX_CENTER_Y }
  )
  expect(line.text).toBe('字幕内容')
  expect(line.lines[0]?.centerY).toBeCloseTo(0.78)
  expect(line.lines[0]?.centerX).toBeCloseTo(0.5)
  expect(line.lines[0]?.heightRatio).toBeCloseTo(0.04)
})

it('inserts a subtitle line the recognizer dropped when it sits on the dialogue row', () => {
  const output = reconcileSubtitleCues([...rowCues, printedCue(3, '一起聊了聊人工智能')], [speech(rowSpeech)])
  expect(output).toContain('一起聊了聊人工智能')
  // The inserted clause splits the sentence; every spoken character survives.
  expect(output.replace('，一起聊了聊人工智能，', '')).toBe(rowSpeech)
})

it('discards text from outside the dialogue row instead of inserting it', () => {
  const output = reconcileSubtitleCues(
    [...rowCues, printedCue(3, '一起聊了聊人工智能', 0.2)],
    [speech(rowSpeech)]
  )
  expect(output).not.toContain('一起聊了聊人工智能')
})

it('discards dated and credited screen text even on the dialogue row', () => {
  const output = reconcileSubtitleCues(
    [...rowCues, printedCue(3, '7月19日商人邹勇展示王林送'), printedCue(9, '摄影记者张寒探访王府')],
    [speech(rowSpeech)]
  )
  expect(output).not.toContain('7月19日')
  expect(output).not.toContain('摄影记者')
})

it('discards burned-in watermark codes', () => {
  const output = reconcileSubtitleCues(
    [...rowCues, printedCue(3, '这就是后来颇有名气的J08888')],
    [speech(rowSpeech)]
  )
  expect(output).not.toContain('J08888')
})

it('does not repeat a line the speech already contains', () => {
  const output = reconcileSubtitleCues([...rowCues, printedCue(0, '今天我们四个人')], [speech(rowSpeech)])
  expect(output.match(/今天我们四个人/g)).toHaveLength(1)
})

it('inserts a dropped line once when two speech windows overlap', () => {
  const output = reconcileSubtitleCues(
    [...rowCues, printedCue(23, '一起聊了聊人工智能')],
    [speech(rowSpeech), speech('我们最近这两年互联网招聘的影响太大了', 22)]
  )
  expect(output.match(/一起聊了聊人工智能/g)).toHaveLength(1)
})

it('recovers an English term the recognizer spelled with Chinese syllables', () => {
  const output = reconcileSubtitleCues(
    [printedCue(0, '你觉得你现在相对于agent'), printedCue(3, '还有什么壁垒')],
    [speech('你觉得你现在相对于A健科还有什么壁垒')]
  )
  expect(output).toContain('相对于agent')
  expect(output).not.toContain('A健科')
})

it('leaves that recovery alone when two overlapping windows both see the line', () => {
  const line = '你觉得你现在相对于agent'
  const spoken = '你觉得你现在相对于A健科还有什么壁垒'
  const output = reconcileSubtitleCues([printedCue(2, line)], [speech(spoken), speech(spoken, 1)])
  expect(output).not.toContain('agent')
})

it('does not take over speech for a Chinese line the OCR misread', () => {
  const output = reconcileSubtitleCues(
    [printedCue(0, '空盆变蛇只是零门槛的获客头')],
    [speech('盆变舌只是临门槛的霍克噱头')]
  )
  expect(output).not.toContain('空盆变蛇')
})

it('inserts a line that repeats a phrase matched minutes earlier', () => {
  const output = reconcileSubtitleCues(
    [
      ...rowCues,
      printedCue(62, '在江西萍乡芦溪县人民西路213号'),
      printedCue(152, '而如今如果再来到江西萍乡芦溪县人民西路213号')
    ],
    [
      speech(rowSpeech),
      speech('他在江西萍乡芦溪县人民西路213号建起了王府', 60),
      speech('回头看王林的一生从一个劳改车间的普通工人到气功大师', 150)
    ]
  )
  expect(output).toContain('而如今如果再来到江西萍乡芦溪县人民西路213号')
})

it('does not insert numbers the recognizer already wrote in digits', () => {
  const speechText = '他们真正关心的是王林到底认识谁。90年代到21世纪初，中国经济高速发展，土地项目审批也放开'
  const output = reconcileSubtitleCues(
    [
      printedCue(0, '他们真正关心的是王林'),
      printedCue(3, '90年代到21世纪初'),
      printedCue(6, '中国经济高速发展'),
      printedCue(9, '土地项目审批也放开'),
      printedCue(12, '他们真正关心的是'),
      printedCue(4, '九十年代到二十一世纪初')
    ],
    [speech(speechText)]
  )
  expect(output).not.toContain('九十年代到二十一世纪初')
  expect(output).toContain('90年代到21世纪初')
})
