// 中文界面：Folio 原版没有 i18n 层，这里用一份对照表把界面文案（文本节点和
// data-n / aria-label / title / placeholder 属性）换成中文，并在 Folio 动态
// 写入新内容时自动跟随翻译。书页上的正文是 PDF 纹理，不受影响。
const DICT = {
  // 顶栏 / 书架
  'Back to the shelf': '返回',
  'All books': '全部书籍',
  'Search': '搜索',
  'Search your books': '搜索全部书籍',
  'Search in this book': '在本书中搜索',
  'Contents and notes': '目录与笔记',
  'Arrange the shelf': '整理书架',
  'Group': '分组',
  'Order': '排序',
  'None': '不分组',
  'Added': '添加时间',
  'Letter': '首字母',
  'Status': '阅读状态',
  'My shelves': '我的书架',
  'Recently read': '最近阅读',
  'Progress': '阅读进度',
  'Most marked': '批注最多',
  'My order': '我的顺序',
  // 分组标题（书架下方与整理书架提示里的全大写短标签）
  'FULL LIBRARY': '全部书籍',
  'BY AUTHOR': '按作者',
  'A–Z': '按首字母',
  'BY STATUS': '按阅读状态',
  'MY SHELVES': '我的书架',
  'ADDED': '添加时间',
  'RECENT': '最近阅读',
  'TITLE': '书名',
  'AUTHOR': '作者',
  'COLOUR': '颜色',
  'SIZE': '字号',
  'PROGRESS': '阅读进度',
  'MARKED': '批注最多',
  'MY ORDER': '我的顺序',
  // 书架分区（分组标题与书单）
  'Reading now': '在读',
  'Not started': '尚未开始',
  'Finished': '已读完',
  'No author': '未知作者',
  'Not on a shelf': '不在任何书架',
  'Type': '版式',
  'About this book': '书籍信息',
  'Light and room': '灯光与房间',
  'Add books': '添加书籍',
  'Settings': '设置',
  'Close': '关闭',
  'Bookshelf': '书架',
  'Pages and tools': '页面与工具',
  'What was found': '搜索结果',
  'The one before': '上一个',
  'The next one': '下一个',
  'End the search': '结束搜索',
  // 底栏
  'Previous page': '上一页',
  'Next page': '下一页',
  'Go to a page': '跳转到页面',
  'Page': '页码',
  'Bookmark': '书签',
  'No tool': '无工具',
  'Tools': '工具',
  'Pen': '钢笔',
  'Pencil': '铅笔',
  'Highlighter': '荧光笔',
  'Eraser': '橡皮',
  'Undo': '撤销',
  'Redo': '重做',
  'Reading glass': '放大镜',
  // 选中文字后的浮条
  'These words': '所选文字',
  'Copy': '复制',
  'Another colour': '换一种颜色',
  'Remove the highlight': '移除高亮',
  'Find in this book': '在本书中查找',
  'A note on the page': '页上笔记',
  'Tool': '工具',
  // 版式面板
  'Size': '字号',
  'Space between lines': '行距',
  'Margins': '版心',
  'Style': '样式',
  'Typeface': '字体',
  'Curiosities': '奇趣样式',
  'Easier to read': '更易读',
  'Details': '细节',
  'Even right edge': '两端对齐',
  'Space between paragraphs': '段间留空',
  'Notes at the end': '注释放在书末',
  'Title on every page': '每页显示标题',
  'Divide words': '单词断行',
  'New books too': '新书也用此设置',
  'Set new books like this': '新书也按此排版',
  'The style as it came': '恢复该样式原貌',
  'Your handwriting moves along with its lines': '手写批注会随行文移动',
  'Go ahead': '继续',
  'Leave it as it is': '保持原样',
  'It could not be set like this': '无法按此方式排版',
  'Novel': '小说',
  'Essay': '散文',
  'Modern': '现代',
  'Classic': '经典',
  'Critical': '校勘',
  'Antique': '古典',
  'Fine press': '精印',
  'Papyrus roll': '纸草卷',
  'English scribe': '英式抄本',
  'Gutenberg': '古腾堡',
  'Alcalá': '阿尔卡拉',
  'Oxford': '牛津',
  'Fraktur': '德文尖角体',
  'Kurrent letter': '库伦特手写',
  'New Typography': '新式排版',
  'Typescript': '打字稿',
  'Song print': '宋版',
  'Gold on indigo': '靛蓝泥金',
  'Shanghai': '上海',
  // 灯光与房间
  'Lights': '光源',
  'Dark pages': '暗色纸张',
  'Wall': '墙面',
  'Board': '桌面',
  'Candle': '蜡烛',
  'Oil lamp': '油灯',
  "Banker's lamp": '银行家台灯',
  'Fireside': '壁炉',
  'Sunny window': '晴窗',
  'Rainy window': '雨窗',
  'Put it out': '熄灭蜡烛',
  'Light the lamp': '点亮油灯',
  'Turn down the wick': '调小灯芯',
  'Switch on': '打开台灯',
  'Switch off': '关闭台灯',
  'Light the fire': '生起炉火',
  'Let it die': '熄灭炉火',
  'Open the curtains': '拉开窗帘',
  'Draw the curtains': '拉上窗帘',
  'The candle burned down': '蜡烛燃尽了',
  'Candle out': '蜡烛熄灭了',
  'Brightness': '亮度',
  'Warmth': '色温',
  'Flicker': '闪烁',
  'Breeze': '微风',
  'Rain': '雨声',
  'Fire': '火光',
  'Sun': '日光',
  'Daylight': '日光',
  'Dimmer': '亮度',
  'Wick': '灯芯',
  'Minutes': '分钟',
  'Side': '位置',
  'candle, never burns out': '蜡烛，不会燃尽',
  // 目录与笔记面板
  'Contents': '目录',
  'Pages': '页面',
  'Your notes': '我的笔记',
  'No bookmarks or marks yet': '还没有书签或批注',
  'This scan has pictures of its pages, but no words to search.': '这本扫描书只有页面图像，没有可搜索的文字。',
  'The ones before': '之前的',
  // 书籍信息 / 设置
  'The book itself': '书本本身',
  'Contents and marks': '目录与批注',
  'Title': '书名',
  'Author': '作者',
  'Shelf': '书架',
  'On no shelf': '不在任何书架',
  'Section': '分区',
  'No section': '无分区',
  'Colour': '颜色',
  'Bound in': '装订',
  'Bind all books like this': '所有书都这样装订',
  'Export the PDF with its marks': '导出带批注的 PDF',
  'Remove the book': '移除书籍',
  'Remove it, with its marks': '连同批注一起移除',
  'Open the book': '打开书本',
  'Save': '保存',
  'Bring back': '恢复',
  'Bin': '废纸篓',
  'Keep it': '保留',
  'Delete them': '删除',
  'Delete them for good': '永久删除',
  'Removed books': '已移除的书籍',
  'New shelf': '新建书架',
  'Sections': '分区',
  'How to': '使用说明',
  'Books wear as you read them': '阅读时书本自然磨损',
  'The other side’s print shows through more strongly': '背面字迹透印更明显',
  'Binding for new books': '新书装订',
  'Paper': '纸张',
  'Wears as you read': '阅读时逐渐磨损',
  'Strong shine-through': '加强透印',
  'New books': '新书',
  'Storage': '存储',
  'Backup': '备份',
  'Save everything in one file': '把全部内容保存为一个文件',
  'Bring a backup back': '从备份恢复',
  'Add Folio to the Home Screen to keep your books safe.': '把 Folio 添加到主屏幕，保护你的书不被清除。',
  'Book wove': '书纹纸',
  'Bright': '亮白纸',
  'Laid': '帘纹纸',
  'Bible': '圣经纸',
  'Newsprint': '新闻纸',
  'Coated': '铜版纸',
  'Papyrus': '纸草纸',
  'Parchment': '羊皮纸',
  'Bamboo paper': '竹纸',
  'Letter paper': '信纸',
  'Indigo paper': '靛蓝纸',
  'Cloth': '布面',
  'Leather': '皮革',
  'Like the others': '与其他书相同',
  'Make the shelf': '新建书架',
  'Library': '书库',
  'Language': '语言',
  'Tick all': '全选',
  'Tick several': '多选',
  'Delete the ticked books': '删除选中的书',
  'Put the ticked books on a shelf': '把选中的书放到书架',
  'Onto a shelf': '放到书架',
  'Open': '打开',
  'Swipe, tap a side, or take the page by a corner': '滑动、点击书页一侧，或捏住页角翻页',
  'Tap the middle to show or hide the buttons': '点击中间以显示或隐藏按钮',
  'Pinch, or tap the text twice': '双指缩放，或双击文字',
  'Hold a word to copy, mark or look it up; draw on for more': '长按文字可复制、高亮或查词；继续拖动可扩展',
  'Touch a page in the air and it stops': '按住悬空的纸页可让它停下',
  'Tap a flag, then once more to go there': '点击书签，再点一次跳转过去',
  'Hold a tool for its colours and more': '长按工具可查看更多颜色与选项',
  'Pen in hand, tap the paper and type': '拿着笔点击纸面即可输入文字',
  'Hold a book to move it along the shelf': '长按书本可沿书架拖动',
  'Weight': '厚度',
  'Tooth': '纹理',
  'Sheen': '光泽',
  'Shade': '色调',
  'Age': '做旧',
  'Wear': '磨损',
  'Back to where you were': '回到之前阅读的位置',
  'Zoom': '缩放',
  'Highlight, blue-black': '高亮，蓝黑',
  'Highlight, graphite': '高亮，石墨',
  'Highlight, yellow': '高亮，黄色',
  'Highlight, pink': '高亮，粉色',
  'Pen, blue-black': '钢笔，蓝黑',
  'Pencil, graphite': '铅笔，石墨',
  'Highlighter, yellow': '荧光笔，黄色',
  'Highlighter, pink': '荧光笔，粉色',
  // 提示
  'Copied': '已复制',
  'Could not copy': '复制失败',
  'The end': '末尾',
  'Front cover': '封面',
  'Exporting…': '正在导出…',
  'Exported': '已导出',
  'Export failed': '导出失败',
  'Import failed': '导入失败',
  'No books in that folder': '该文件夹里没有书',
  'That is not a Folio backup': '这不是 Folio 备份文件',
  'No connection': '没有网络连接',
  'Nothing found': '没有找到内容',
  'Fetching it': '正在获取',
  'On the shelf': '已在书架',
  'Fetch it': '获取',
  'Catalogue': '在线书库',
  'Search free libraries': '搜索免费图书馆',
  // 在线书库面板：书库名与语言筛选
  'Internet Archive': '互联网档案馆',
  'Wikisource': '维基文库',
  'Ancient Greek': '古希腊语',
  'Greek': '希腊语',
  'English': '英语',
  'French': '法语',
  'German': '德语',
  'Italian': '意大利语',
  'Spanish': '西班牙语',
  'Latin': '拉丁语',
  'Dutch': '荷兰语',
  'Portuguese': '葡萄牙语',
  'Hebrew': '希伯来语',
  'Arabic': '阿拉伯语',
  'Persian': '波斯语',
  'Russian': '俄语',
  'Chinese': '中文',
  'Japanese': '日语',
  'Polish': '波兰语',
  'Swedish': '瑞典语',
  'Danish': '丹麦语',
  'Norwegian': '挪威语',
  'Finnish': '芬兰语',
  'Hungarian': '匈牙利语',
  'Czech': '捷克语',
  'Turkish': '土耳其语',
  'Yiddish': '意第绪语',
  'Urdu': '乌尔都语',
  'Sanskrit': '梵语',
  'The shelf’s name': '书架名称',
  'The shelf\'s name': '书架名称',
  'A section’s name': '分区名称',
  'Remove the shelf; its books stay': '移除书架，书会保留',
  'Remove the shelf': '移除书架',
  'Name of a new shelf': '新书架名称',
  'A picture of your own': '自定义图片',
  'Its own cover': '使用原书封面',
  "The PDF's first page": '使用 PDF 首页',
  'Stamped': '压印',
  'Its name': '名称',
  'Clear': '清除',
  'Put back': '放回',
  'Lead': '笔芯',
  'Thickness': '粗细',
  'Strength': '力度',
  'Steadiness': '稳定度',
  'Pencil, 2H': '铅笔，2H',
  'Undo; with ⇧, redo': '撤销；加 ⇧ 重做',
  'Highlighter, pen, pencil, eraser': '荧光笔、钢笔、铅笔、橡皮',
  'Page, or book': '页码或书号',
}

const RULES = [
  [/^Back to page (.+), where you were reading$/, '回到第 $1 页'],
  [/^Go on reading at page (.+)$/, '继续阅读，第 $1 页'],
  [/^Go to page (.+)$/, '跳转到第 $1 页'],
  [/^Page (.+)$/, '第 $1 页'],
  [/^Arrange the shelf: (.+)$/, (_, rest) => `整理书架：${translate(rest)}`],
  [/^(.+) ↓$/, (_, label) => `${translate(label)} ↓`],
  [/^(.+), reversed: tap to turn round$/, (_, label) => `${translate(label)}（倒序）：再点一次切换`],
  [/^(.+): tap to turn round$/, (_, label) => `${translate(label)}：再点一次切换`],
  [/^(.+): up$/, (_, label) => `${translate(label)}：上移`],
  [/^(.+): down$/, (_, label) => `${translate(label)}：下移`],
  [/^Highlight, (.+)$/, '高亮，$1'],
  [/^Put back: (.+)$/, '放回：$1'],
  [/^candle, (.+) minutes? left$/, '蜡烛，还剩 $1 分钟'],
  [/^(\d+|\S+) minutes?$/, '$1 分钟'],
  [/^(\d+|\S+) pages?$/, '$1 页'],
  [/^(\d+) minutes? left$/, '还剩 $1 分钟'],
  [/^(.+): (\d+) of (\d+)$/, '$1：第 $2 / $3 项'],
  [/^(\d+) of (\d+)$/, '第 $1 / $2 项'],
  [/^(.+) of (\d+)$/, '$1 / $2'],
  [/^(Pen|Pencil|Highlighter|Eraser), (.+)$/, '$1，$2'],
  [/^([\d.]+ [GMK]B) of ([\d.]+ [GMK]B)$/, '$1 / $2'],
  [/^(.+) saved$/, '已保存 $1 本'],
  [/^(\d+) books?$/, '$1 本书'],
  [/^(.+) as it came$/, '$1（原始）'],
  [/^(\d+) percent read$/, '已读 $1%'],
  [/^(.+) more to come$/, '还有 $1 项'],
  [/^Not to be had: (.+)$/, '无法获取：$1'],
  [/^tr\. (.+)$/, '译：$1'],
  [/^Exported with (.+) marks?$/, '已导出（含 $1 处批注）'],
  [/^(\d+) pages? left$/, '剩余 $1 页'],
]

/** 把一句 Folio 英文界面文案换成中文；不是界面文案时原样返回。 */
function translate(text) {
  if (typeof text !== 'string' || !text) return text
  const trimmed = text.trim()
  if (!trimmed || !/[A-Za-z]/.test(trimmed)) return text
  const direct = DICT[trimmed]
  if (direct !== undefined) return text.replace(trimmed, direct)
  for (const [re, to] of RULES) {
    if (re.test(trimmed)) {
      const next = trimmed.replace(re, to)
      return text.replace(trimmed, next)
    }
  }
  // 以 " · " 拼接的书目行（作者 · 语言 · 译者 · 卷次 · 年份）：逐段翻译
  const parts = trimmed.split(' · ')
  if (parts.length > 1) {
    let changed = false
    const next = parts
      .map((part) => {
        if (DICT[part] !== undefined) {
          changed = true
          return DICT[part]
        }
        const m = /^tr\. (.+)$/.exec(part)
        if (m) {
          changed = true
          return `译：${m[1]}`
        }
        return part
      })
      .join(' · ')
    if (changed) return text.replace(trimmed, next)
  }
  return text
}

const ATTRS = ['data-n', 'aria-label', 'title', 'placeholder']
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'CANVAS', 'svg', 'SVG'])

function fixAttr(el, attr) {
  if (!el || el.nodeType !== 1 || SKIP.has(el.tagName)) return
  const value = el.getAttribute(attr)
  if (value === null) return
  if (value === '') {
    // 原版搜索框的 placeholder 留空：用中文的 aria-label 作为可见提示
    if (attr === 'placeholder' && el.tagName === 'INPUT' && el.type === 'search') {
      const zh = translate(el.getAttribute('aria-label') || '')
      if (zh && /[\u4e00-\u9fff]/.test(zh)) el.setAttribute('placeholder', zh)
    }
    return
  }
  const next = translate(value)
  if (next !== value) el.setAttribute(attr, next)
}

function walk(node) {
  if (!node) return
  if (node.nodeType === 3) {
    const parent = node.parentElement
    if (parent && !SKIP.has(parent.tagName)) {
      const next = translate(node.nodeValue)
      if (next !== node.nodeValue) node.nodeValue = next
    }
    return
  }
  if (node.nodeType !== 1 || SKIP.has(node.tagName)) return
  for (const attr of ATTRS) if (node.hasAttribute(attr)) fixAttr(node, attr)
  for (const child of node.childNodes) walk(child)
}

function install() {
  if (window.__mylikeZh) return
  window.__mylikeZh = true
  try {
    document.documentElement.lang = 'zh-CN'
  } catch {}
  if (document.title === 'Folio') document.title = 'Folio 阅读器'
  const root = document.body || document.documentElement
  walk(root)
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.attributeName && ATTRS.includes(record.attributeName)) fixAttr(record.target, record.attributeName)
      } else if (record.type === 'characterData') {
        walk(record.target)
      } else {
        for (const node of record.addedNodes) walk(node)
      }
    }
  })
  observer.observe(root, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ATTRS
  })
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once: true })
else install()
