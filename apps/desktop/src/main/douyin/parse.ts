import JSONbigFactory from 'json-bigint'
import type {
  Media,
  Work,
  FavoriteFolder,
  FavoriteMixSummary,
  CommentPage,
  WorkComment,
  CommentMediaSource,
  DanmakuInfo,
  DanmakuItem,
  DanmakuPage,
  MediaChapter
} from '../../shared/contracts'
import { AppError } from '../errors'
import { safeMediaUrl } from '../../shared/media-url'
import {
  assertBusinessResponse,
  assertDetailResponse,
  collectionRead,
  contentRead,
  type ResponseContext
} from './response-policy'

const JSONbig = JSONbigFactory({ storeAsString: true, protoAction: 'error', constructorAction: 'error' })
type Obj = Record<string, any>

export { safeMediaUrl }
function urls(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.map(safeMediaUrl).filter((u): u is string => !!u))]
}
function first(value: unknown): string | null {
  return urls(value)[0] ?? null
}
function imageCover(value: unknown): string | null {
  const image = object(value)
  return (
    first(image.url_list) ??
    first(object(image.display_image).url_list) ??
    first(object(image.origin_image).url_list) ??
    first(image.download_url_list) ??
    first(object(image.image_url).url_list)
  )
}
function platformDuration(value: unknown): number {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : 0
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
}
function nonNegativeCount(value: unknown): number {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : 0
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
}
/** Keeps an omitted or malformed count distinct from a real zero. */
function optionalCount(value: unknown): number | null {
  if (value == null) return null
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}
/** Normalizes the platform's optional colour hints without inventing a style. */
function danmakuColor(value: unknown): string | null {
  const list = Array.isArray(value) ? value : value ? [value] : []
  for (const entry of list) {
    const style = object(entry)
    for (const candidate of [
      style.color,
      style.font_color,
      style.text_color,
      style.fontColor,
      style.textColor
    ]) {
      if (typeof candidate === 'string' && /^#?[0-9a-fA-F]{6}$/.test(candidate.trim()))
        return `#${candidate.trim().replace(/^#/, '').toLowerCase()}`
      if (typeof candidate === 'number' && Number.isSafeInteger(candidate)) {
        const hex = candidate.toString(16).padStart(6, '0')
        if (/^[0-9a-f]{6}$/.test(hex)) return `#${hex}`
      }
    }
  }
  return null
}
const AUTHOR_PROFILE_PREFIX = 'https://www.douyin.com/user/'
function authorProfileUrl(value: unknown): string | null {
  const raw = text(value).trim()
  if (!raw || raw.length > 2048) return null
  try {
    const url = new URL(raw)
    if (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      (url.hostname === 'douyin.com' || url.hostname === 'www.douyin.com') &&
      url.pathname.startsWith('/user/') &&
      url.pathname.length > '/user/'.length
    )
      return url.href
  } catch {
    // Fall through to the derived profile URL.
  }
  return null
}
function pageCursor(value: unknown, hasMore: boolean, collection = false): string {
  let cursor: string
  try {
    cursor = numericId(value ?? (hasMore ? undefined : '0'))
  } catch (error) {
    if (!collection) throw error
    throw new AppError('UPSTREAM_CHANGED', '收藏接口缺少有效分页游标，已保留断点。')
  }
  if (hasMore && /^0+$/.test(cursor))
    throw new AppError(
      collection ? 'UPSTREAM_CHANGED' : 'INVALID_RESPONSE',
      '仍有更多内容但分页游标已归零，已保留断点。'
    )
  return cursor
}
function object(value: unknown): Obj {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {}
}
function jsonObject(value: unknown): Obj {
  if (typeof value !== 'string') return object(value)
  try {
    return object(JSONbig.parse(value))
  } catch {
    return {}
  }
}
function text(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value))
    return value
      .map((item) => text(item))
      .filter(Boolean)
      .join('')
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entry = value as Obj
    return text(entry.text ?? entry.content ?? entry.title ?? entry.desc)
  }
  return ''
}
function articleCaption(value: unknown): string {
  const article = jsonObject(object(value).article_info ?? object(value).articleInfo),
    content = jsonObject(article.article_content)
  return text(content.markdown ?? content.content ?? content.text)
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, 20_000)
}
export function numericId(value: unknown): string {
  const id =
    typeof value === 'string'
      ? value
      : typeof value === 'number' && Number.isSafeInteger(value)
        ? String(value)
        : ''
  if (!/^\d{1,30}$/.test(id)) throw new AppError('INVALID_RESPONSE', '平台返回了无效的作品标识或分页游标。')
  return id
}

export function parseResponse(body: string, status: number, context: ResponseContext = {}): Obj {
  if (body.length > 16 * 1024 * 1024)
    throw new AppError('INVALID_RESPONSE', '接口响应过大，已停止处理。', 'body.oversized')
  if (status === 401 || status === 403)
    throw new AppError('AUTH_REQUIRED', '登录或验证状态需要处理，请打开抖音窗口。', 'http.auth')
  if (status === 429) throw new AppError('RATE_LIMITED', '接口暂时限流，请稍后再试。', 'http.rate_limit')
  if (status < 200 || status >= 300)
    throw new AppError('NETWORK_ERROR', '平台请求未成功，请稍后重试。', 'http.error')
  if (/<(?:html|!doctype)/i.test(body.slice(0, 500)))
    throw new AppError(
      'VERIFICATION_REQUIRED',
      '接口返回网页，请打开抖音窗口检查登录或人工验证。',
      'body.html'
    )
  if (!body.trim())
    throw new AppError(
      collectionRead(context.operation) ||
        ['detail', 'comments', 'commentReplies'].includes(context.operation ?? '')
        ? 'UPSTREAM_RISK_CONTROL'
        : 'EMPTY_RESPONSE',
      '平台返回空响应，未确认列表末尾，进度未推进。',
      'body.empty'
    )
  let decoded: unknown
  try {
    decoded = JSONbig.parse(body)
  } catch {
    throw new AppError('INVALID_RESPONSE', '接口没有返回有效 JSON，当前进度未推进。', 'body.invalid_json')
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))
    throw new AppError(
      contentRead(context.operation) ? 'UPSTREAM_CHANGED' : 'INVALID_RESPONSE',
      '接口顶层没有返回有效对象，响应结构需要检查。',
      'payload.invalid_type'
    )
  const data = decoded as Obj
  if (!Object.keys(data).length)
    throw new AppError(
      collectionRead(context.operation) ||
        ['detail', 'comments', 'commentReplies'].includes(context.operation ?? '')
        ? 'UPSTREAM_RISK_CONTROL'
        : 'EMPTY_RESPONSE',
      '平台返回空响应，未确认列表末尾，进度未推进。',
      'payload.empty_object'
    )
  assertBusinessResponse(data, context)
  if (context.operation === 'detail' && context.workId) assertDetailResponse(data, context.workId)
  return data
}

function commentAttachments(row: Obj): CommentMediaSource[][] {
  const imageList = Array.isArray(row.image_list) ? row.image_list.slice(0, 9) : []
  const stickers = [
    row.sticker,
    row.sticker_info,
    row.emoji,
    row.emoji_info,
    row.sticker_list,
    row.emoji_detail_list
  ].flatMap((value: unknown) => (Array.isArray(value) ? value.slice(0, 9) : [value]))
  const attachments = new Map<string, CommentMediaSource[]>()
  const mediaUrls = (value: unknown) => {
    const candidate = object(value)
    const list = Array.isArray(value)
      ? value
      : [value, candidate.url, ...(Array.isArray(candidate.url_list) ? candidate.url_list : [])]
    return urls(list.slice(0, 8))
  }
  for (const value of [...imageList, ...stickers]) {
    const item = object(value)
    const video = object(item.video)
    const images = [
      item.animated_url,
      item.animation_url,
      item.animate_url,
      item.dynamic_url,
      item.gif_url,
      item.origin_url,
      item.sticker_url,
      item.emoji_url,
      item.image_url,
      item.url_list,
      value,
      item.display_image,
      item.static_url,
      item.thumb_url,
      item.thumbnail
    ]
    const videoUrls = [item.video_url, item.play_addr, video.play_addr, video.download_addr].flatMap(
      mediaUrls
    )
    const sources = new Map<string, CommentMediaSource>()
    for (const url of [...videoUrls, ...images.flatMap(mediaUrls)]) {
      const type =
        videoUrls.includes(url) || /\.(?:mp4|webm)(?:[?#]|$)|[?&]mime_type=video[_%/]/i.test(url)
          ? 'video'
          : 'image'
      sources.set(url, { url, type })
    }
    const candidates = [...sources.values()].slice(0, 8)
    if (candidates.length) attachments.set(candidates[0]!.url, candidates)
  }
  return [...attachments.values()].slice(0, 9)
}

export function parseCommentPage(data: Obj, workId: string, requestedCursor: string): CommentPage {
  const fail = () =>
    new AppError('INVALID_RESPONSE', '抖音未返回有效的评论列表，请稍后重试。', 'payload.schema')
  const more = [1, true, '1'].includes(data.has_more)
  if (!more && ![0, false, '0'].includes(data.has_more)) throw fail()
  const rows = data.comments === null && !more && String(data.status_code) === '0' ? [] : data.comments
  if (!Array.isArray(rows)) throw fail()
  const items = new Map<string, WorkComment>()
  const count = (value: unknown) => {
    const parsed =
      typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)) ? Number(value) : 0
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
  }
  for (const value of rows) {
    const row = object(value)
    const cid = text(row.cid) || (Number.isSafeInteger(row.cid) ? String(row.cid) : '')
    if (!/^\d{1,30}$/.test(cid) || /^0+$/.test(cid)) continue
    if (row.aweme_id != null && String(row.aweme_id) !== workId)
      throw new AppError('INVALID_RESPONSE', '评论与当前作品不一致，请重试。', 'payload.target_mismatch')
    const user = object(row.user)
    const timestamp = count(row.create_time)
    items.set(cid, {
      id: cid,
      text: text(row.text).slice(0, 4000),
      author: text(user.nickname).slice(0, 100) || '抖音用户',
      avatarUrl: first(object(user.avatar_thumb).url_list),
      attachments: commentAttachments(row),
      publishedAt: timestamp > 0 && timestamp < 32_503_680_000 ? timestamp : null,
      likes: count(row.digg_count),
      replies: count(row.reply_comment_total)
    })
  }
  if (rows.length && !items.size) throw fail()
  if (more && !items.size) throw fail()
  const nextCursor = more ? pageCursor(data.cursor, true) : null
  if (nextCursor === requestedCursor) throw new AppError('CURSOR_STALLED', '评论分页没有推进，请重试。')
  return { items: [...items.values()], nextCursor }
}

export function parseLikeState(data: Obj, workId: string): boolean {
  assertDetailResponse(data, workId)
  const detail = object(data.aweme_detail)
  if (numericId(detail.aweme_id) !== workId)
    throw new AppError('INVALID_RESPONSE', '核验详情与目标作品不一致。')
  if (detail.user_digged === 1 || detail.user_digged === '1') return true
  if (detail.user_digged === 0 || detail.user_digged === '0') return false
  throw new AppError('LIKE_STATE_UNKNOWN', '平台未返回明确的当前点赞状态，请在作品原页核对。')
}
export function parseUnlikeResult(data: Obj): void {
  parseWriteResult(data)
}
export function parseWriteResult(data: Obj): void {
  if (String(data.status_code) !== '0') {
    const reason = text(data.status_msg ?? data.message ?? data.msg ?? data.error)
    const code = data.status_code == null ? '' : `（状态码 ${String(data.status_code)}）`
    throw new AppError(
      'WRITE_UNCONFIRMED',
      reason ? `平台拒绝了请求${code}：${reason}` : `平台未返回明确的成功确认${code}。`
    )
  }
}
export function parseFavoriteState(
  data: Obj,
  workId: string
): { collected: boolean; work: Work; type: string } {
  assertDetailResponse(data, workId)
  const detail = object(data.aweme_detail)
  if (![0, 1, '0', '1'].includes(detail.collect_stat))
    throw new AppError(
      'UPSTREAM_CHANGED',
      '平台未返回明确的收藏状态 collect_stat，请重新读取或在原页核对。',
      'payload.favorite_state'
    )
  return {
    collected: String(detail.collect_stat) === '1',
    work: parseWork(detail),
    type: detail.aweme_type == null ? '0' : numericId(detail.aweme_type)
  }
}
export function parseFavoriteFolder(value: unknown): Omit<FavoriteFolder, 'localCount'> {
  const entry = object(value)
  return {
    id: numericId(entry.collects_id_str ?? entry.collects_id),
    title: text(entry.collects_name ?? entry.name).slice(0, 500) || '未命名收藏夹',
    remoteCount: Math.max(0, Number(entry.aweme_count ?? entry.total_number ?? entry.total ?? 0) || 0),
    ...(entry.status == null ? {} : { private: String(entry.status) === '0' }),
    ...(entry.collects_cover == null ? {} : { coverUrl: first(entry.collects_cover?.url_list) })
  }
}
export function parseWork(value: unknown): Work {
  const data = object(value),
    video = object(data.video),
    durationValue = platformDuration(data.duration) || platformDuration(video.duration),
    author = object(data.author),
    awemeTypeValue =
      typeof data.aweme_type === 'number' && Number.isSafeInteger(data.aweme_type)
        ? data.aweme_type
        : typeof data.aweme_type === 'string' && /^\d{1,10}$/.test(data.aweme_type)
          ? Number(data.aweme_type)
          : null,
    article = jsonObject(data.article_info ?? data.articleInfo),
    articleContent = jsonObject(article.article_content),
    share = jsonObject(data.share_info ?? data.shareInfo),
    images = Array.isArray(data.images) ? data.images : [],
    isText =
      Object.keys(article).length > 0 &&
      (Object.keys(articleContent).length > 0 ||
        [
          article.title,
          article.article_title,
          article.desc,
          articleContent.title,
          articleContent.markdown
        ].some((value) => text(value).trim().length > 0)),
    // 对文字作品，desc 往往只是话题标签，真正的文章标题在 article_title。
    title =
      (isText ? text(article.article_title) || text(article.title) : '') ||
      text(data.desc) ||
      text(data.title) ||
      text(data.article_title) ||
      text(article.title) ||
      text(article.article_title) ||
      text(article.desc) ||
      text(articleContent.title) ||
      text(articleContent.markdown) ||
      text(share.share_title)
  const authorId =
    typeof author.sec_uid === 'string' && /^[A-Za-z0-9_-]{8,200}$/.test(author.sec_uid)
      ? author.sec_uid
      : null
  const authorUrl =
    authorProfileUrl(author.profile_url ?? author.profileUrl ?? data.author_url) ??
    (authorId ? `${AUTHOR_PROFILE_PREFIX}${authorId}` : null)
  const diggCount = optionalCount(object(data.statistics).digg_count ?? data.digg_count)
  return {
    id: numericId(data.aweme_id),
    title: title.slice(0, 20_000),
    author: text(author.nickname).slice(0, 500),
    authorId,
    authorUrl,
    publishedAt: Number.isSafeInteger(data.create_time) ? data.create_time : 0,
    durationMs: Number.isSafeInteger(durationValue) && durationValue > 0 ? durationValue : 0,
    diggCount,
    coverUrl:
      first(video.cover?.url_list) ??
      first(video.origin_cover?.url_list) ??
      first(video.dynamic_cover?.url_list) ??
      first(video.ai_dynamic_cover?.url_list) ??
      imageCover(images[0]),
    mediaType: isText || awemeTypeValue === 163 ? 'text' : images.length ? 'gallery' : 'video',
    isLive: images.some((image: unknown) => !!(object(image).video || object(image).live_image)),
    awemeType: awemeTypeValue
  }
}
export function parseLikedPage(
  data: Obj,
  options: { allowEmpty?: boolean } = {}
): { items: Work[]; cursor: string; hasMore: boolean } {
  assertBusinessResponse(data, { operation: 'likes' })
  if (!Array.isArray(data.aweme_list))
    throw new AppError('INVALID_RESPONSE', '喜欢列表缺少必要字段，进度未推进。')
  if (![0, 1, false, true, '0', '1'].includes(data.has_more))
    throw new AppError('INVALID_RESPONSE', '接口未提供可信的分页结束标记。')
  const hasMore = data.has_more === 1 || data.has_more === true || data.has_more === '1'
  if (!data.aweme_list.length && hasMore) {
    if (!options.allowEmpty)
      throw new AppError('EMPTY_PAGE', '平台返回空列表但仍标记更多，未确认末尾，已保留断点。')
    if (data.max_cursor == null || /^0+$/.test(String(data.max_cursor)))
      throw new AppError('EMPTY_PAGE', '空页没有提供可继续的游标。')
  }
  const cursor = pageCursor(data.max_cursor, hasMore)
  return { items: data.aweme_list.map(parseWork), cursor, hasMore }
}
export function parseIdentity(data: Obj): { remoteId: string; nickname: string; avatarUrl: string | null } {
  const user = object(data.user)
  if (typeof user.sec_uid !== 'string' || !/^[A-Za-z0-9_-]{8,200}$/.test(user.sec_uid))
    throw new AppError(
      'AUTH_REQUIRED',
      '尚未取得登录身份，请在抖音窗口完成登录后重新核验。',
      'payload.identity'
    )
  return {
    remoteId: user.sec_uid,
    nickname: text(user.nickname),
    avatarUrl: first(user.avatar_thumb?.url_list)
  }
}
export interface CollectionPage {
  items: Work[]
  cursor: string
  hasMore: boolean
  skipped: { position: number; workId?: string }[]
  received: number
}
export function parseFavoritesPage(data: Obj, options: { allowEmpty?: boolean } = {}): CollectionPage {
  assertBusinessResponse(data, { operation: 'favorites' })
  const list = collectionList(data, 'aweme_list', '收藏作品')
  if (![0, 1, false, true, '0', '1'].includes(data.has_more))
    throw new AppError('UPSTREAM_CHANGED', '收藏接口缺少可信的分页结束标记。')
  const hasMore = [1, true, '1'].includes(data.has_more)
  const cursor = pageCursor(data.cursor ?? data.max_cursor, hasMore, true)
  if (hasMore && !list.length && !options.allowEmpty)
    throw new AppError('EMPTY_PAGE', '收藏返回空列表但仍标记更多，断点未推进。')
  const items: Work[] = [],
    skipped: CollectionPage['skipped'] = []
  for (const [position, value] of list.entries()) {
    try {
      items.push(parseWork(value))
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'INVALID_RESPONSE') throw error
      const id = object(value).aweme_id
      skipped.push({
        position: position + 1,
        ...(typeof id === 'string' && /^\d{1,30}$/.test(id) ? { workId: id } : {})
      })
    }
  }
  return { items, cursor, hasMore, skipped, received: list.length }
}
export interface MixPage {
  /** Collection metadata from mix_info when the platform includes it. */
  mix: { id: string; name: string; author: string } | null
  items: Work[]
  cursor: string
  hasMore: boolean
  skipped: CollectionPage['skipped']
  received: number
}
/**
 * Parses one page of a Douyin collection (mix). The collection id must match
 * the requested mix_id so a mismatched response can never be imported.
 */
export function parseMixPage(data: Obj, mixId: string, options: { allowEmpty?: boolean } = {}): MixPage {
  assertBusinessResponse(data, { operation: 'mixItems' })
  const list = collectionList(data, 'aweme_list', '合集作品')
  if (![0, 1, false, true, '0', '1'].includes(data.has_more))
    throw new AppError('UPSTREAM_CHANGED', '合集接口缺少可信的分页结束标记。')
  const hasMore = [1, true, '1'].includes(data.has_more)
  const cursor = pageCursor(data.cursor ?? data.max_cursor, hasMore, true)
  if (hasMore && !list.length && !options.allowEmpty)
    throw new AppError('EMPTY_PAGE', '合集返回空列表但仍标记更多，进度未推进。')
  const info = object(data.mix_info)
  const infoId = info.mix_id == null ? '' : String(info.mix_id)
  if (infoId && !/^\d{1,30}$/.test(infoId))
    throw new AppError('UPSTREAM_CHANGED', '合集接口返回了无效的合集标识。')
  if (infoId && infoId !== mixId)
    throw new AppError('UPSTREAM_CHANGED', '合集接口返回的合集与请求的合集不一致。')
  let name = text(info.mix_name ?? info.name ?? info.title).trim()
  let author = text(object(info.author).nickname).trim()
  // Recent responses sometimes omit the top-level mix_info name; the same
  // metadata may still ride on the first listed works.
  if (!name || !author) {
    for (const entry of list.slice(0, 5)) {
      const itemInfo = object(object(entry).mix_info)
      const itemId = itemInfo.mix_id == null ? '' : String(itemInfo.mix_id)
      if (itemId && itemId !== mixId) continue
      if (!name) name = text(itemInfo.mix_name ?? itemInfo.name ?? itemInfo.title).trim()
      if (!author) author = text(object(itemInfo.author).nickname).trim()
      if (name && author) break
    }
  }
  const mix =
    infoId || name || author
      ? { id: infoId || mixId, name: name.slice(0, 200), author: author.slice(0, 500) }
      : null
  const items: Work[] = [],
    skipped: CollectionPage['skipped'] = []
  for (const [position, value] of list.entries()) {
    try {
      items.push(parseWork(value))
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'INVALID_RESPONSE') throw error
      const id = object(value).aweme_id
      skipped.push({
        position: position + 1,
        ...(typeof id === 'string' && /^\d{1,30}$/.test(id) ? { workId: id } : {})
      })
    }
  }
  return { mix, items, cursor, hasMore, skipped, received: list.length }
}
/**
 * Reads the collection a single work belongs to from a work detail response.
 * Returns null when the work is not part of any collection.
 */
export function parseWorkMix(data: Obj, workId: string): { id: string; name: string; author: string } | null {
  assertDetailResponse(data, workId)
  const detail = object(data.aweme_detail)
  const info = object(detail.mix_info ?? detail.mixInfo)
  const infoId = info.mix_id == null ? '' : String(info.mix_id)
  if (!/^\d{8,30}$/.test(infoId)) return null
  const name = text(info.mix_name ?? info.mixName ?? info.name ?? info.title).trim()
  const author = text(object(info.author).nickname).trim()
  return { id: infoId, name: name.slice(0, 200), author: author.slice(0, 500) }
}
function collectionList(data: Obj, field: string, label: string): unknown[] {
  if (Array.isArray(data[field])) return data[field]
  // Empty collection endpoints can omit their array or return null. This is
  // only a candidate end when both business success and has_more=0 are explicit;
  // the collector still confirms it twice and the store protects nonempty folders.
  if (data[field] == null && String(data.status_code) === '0' && [0, false, '0'].includes(data.has_more))
    return []
  throw new AppError('UPSTREAM_CHANGED', `${label}列表缺少有效的作品或收藏夹数组，进度未推进。`)
}
export function parseFavoriteFolders(
  data: Obj,
  options: { allowEmpty?: boolean } = {}
): {
  folders: Omit<FavoriteFolder, 'localCount'>[]
  cursor: string
  hasMore: boolean
} {
  assertBusinessResponse(data, { operation: 'folders' })
  if (![0, 1, false, true, '0', '1'].includes(data.has_more))
    throw new AppError('UPSTREAM_CHANGED', '收藏夹接口缺少可信的列表或结束标记。')
  const list = collectionList(data, 'collects_list', '收藏夹')
  const hasMore = [1, true, '1'].includes(data.has_more)
  if (hasMore && !list.length && !options.allowEmpty)
    throw new AppError('EMPTY_PAGE', '收藏夹返回空列表但仍标记更多，断点未推进。')
  return {
    folders: list.map((value) => {
      try {
        return parseFavoriteFolder(value)
      } catch {
        throw new AppError('UPSTREAM_CHANGED', '收藏夹列表存在缺失或无效的收藏夹标识，原有分类保留。')
      }
    }),
    cursor: pageCursor(data.cursor ?? data.max_cursor, hasMore, true),
    hasMore
  }
}
/**
 * Parses one page of the collections starred by the account (收藏 → 合集).
 * Display metadata is best-effort; entries without a valid collection id are
 * skipped so one malformed row cannot hide the picker.
 */
export function parseMixList(
  data: Obj,
  options: { allowEmpty?: boolean } = {}
): { mixes: FavoriteMixSummary[]; cursor: string; hasMore: boolean } {
  assertBusinessResponse(data, { operation: 'mixList' })
  if (![0, 1, false, true, '0', '1'].includes(data.has_more))
    throw new AppError('UPSTREAM_CHANGED', '收藏合集接口缺少可信的列表或结束标记。')
  const list = collectionList(data, 'mix_infos', '合集')
  const hasMore = [1, true, '1'].includes(data.has_more)
  if (hasMore && !list.length && !options.allowEmpty)
    throw new AppError('EMPTY_PAGE', '收藏合集返回空列表但仍标记更多，断点未推进。')
  const mixes: FavoriteMixSummary[] = []
  const seen = new Set<string>()
  for (const value of list) {
    const row = object(value)
    const raw = row.mix_id
    const mixId =
      typeof raw === 'string'
        ? raw
        : typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0
          ? String(raw)
          : ''
    if (!/^\d{1,30}$/.test(mixId) || seen.has(mixId)) continue
    seen.add(mixId)
    const statis = object(row.statis)
    mixes.push({
      mixId,
      title: (text(row.mix_name ?? row.name ?? row.title).trim() || `合集 ${mixId.slice(-6)}`).slice(0, 200),
      author: text(object(row.author).nickname).trim().slice(0, 500),
      coverUrl: first(object(row.cover_url).url_list),
      episodeCount: nonNegativeCount(statis.updated_to_episode),
      playCount: nonNegativeCount(statis.play_vv)
    })
  }
  return {
    mixes,
    cursor: pageCursor(data.cursor ?? data.max_cursor, hasMore, true),
    hasMore
  }
}
function danmakuInfo(value: Obj, video: Obj): DanmakuInfo | null {
  const control = object(value.danmaku_control)
  const token = typeof value.authentication_token === 'string' ? value.authentication_token.trim() : ''
  if (!token || token.length > 4096) return null
  return {
    count: nonNegativeCount(control.danmaku_cnt),
    enabled: [true, 1, '1'].includes(control.enable_danmaku as never),
    token,
    durationMs: platformDuration(video.duration)
  }
}
/** One 32-second window of danmaku. An empty window is valid, not an error. */
export function parseDanmaku(data: Obj, workId: string, start: number, end: number): DanmakuPage {
  const rows = data.danmaku_list
  if (rows != null && !Array.isArray(rows))
    throw new AppError('UPSTREAM_CHANGED', '弹幕接口缺少有效的弹幕数组。', 'payload.schema')
  const items = new Map<string, DanmakuItem>()
  for (const value of (rows ?? []) as unknown[]) {
    const row = object(value)
    if (row.item_id != null && String(row.item_id) !== workId)
      throw new AppError('INVALID_RESPONSE', '弹幕与当前作品不一致，请重试。', 'payload.target_mismatch')
    const offset = row.offset_time
    const timeMs =
      typeof offset === 'number'
        ? offset
        : typeof offset === 'string' && /^\d+$/.test(offset)
          ? Number(offset)
          : NaN
    if (!Number.isSafeInteger(timeMs) || timeMs < 0) continue
    const label = text(row.text).replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!label) continue
    const id = text(row.danmaku_id) || `${timeMs}-${items.size}`
    items.set(id, {
      id,
      timeMs: Math.min(timeMs, end),
      text: label,
      color: danmakuColor(object(row.extra).style_list)
    })
  }
  return {
    items: [...items.values()].sort((a, b) => a.timeMs - b.timeMs),
    start,
    end,
    total: nonNegativeCount(data.total)
  }
}
function parseChapters(value: unknown, durationMs: number): MediaChapter[] {
  if (!Array.isArray(value)) return []
  const chapters = new Map<number, MediaChapter>()
  for (const candidate of value) {
    const row = object(candidate)
    const rawTime = row.timestamp
    const timeMs =
      typeof rawTime === 'number'
        ? rawTime
        : typeof rawTime === 'string' && /^\d+$/.test(rawTime)
          ? Number(rawTime)
          : -1
    const title = text(row.desc ?? row.title ?? row.name)
      .trim()
      .slice(0, 200)
    const detail = text(row.detail).trim().slice(0, 2000)
    if (
      !Number.isSafeInteger(timeMs) ||
      timeMs < 0 ||
      (durationMs > 0 && timeMs >= durationMs) ||
      !title ||
      chapters.has(timeMs)
    )
      continue
    chapters.set(timeMs, { timeMs, title, detail })
  }
  return [...chapters.values()].sort((a, b) => a.timeMs - b.timeMs)
}
export function parseMedia(data: Obj): Media {
  if (!data.aweme_detail)
    throw new AppError('WORK_UNAVAILABLE', '暂时无法取得作品详情，可能需要验证或作品已不可访问。')
  const value = object(data.aweme_detail),
    video = object(value.video),
    music = object(value.music)
  const videos = [
    ...new Set([
      ...urls(video.play_addr_h264?.url_list),
      ...(Array.isArray(video.bit_rate) ? video.bit_rate : [])
        .filter((rate: Obj) => !/bytevc1|h265|hevc/i.test(text(rate.gear_name)))
        .flatMap((rate: Obj) => urls(rate.play_addr?.url_list)),
      ...urls(video.play_addr?.url_list)
    ])
  ].slice(0, 12)
  const images = (Array.isArray(value.images) ? value.images : []).map((image: Obj) => {
    const url = imageCover(image)
    if (!url) throw new AppError('INVALID_RESPONSE', '图集存在无法识别的图片地址，未打乱原图顺序。')
    return {
      url,
      liveUrl:
        first(image.video?.play_addr?.url_list) ??
        first(image.live_image?.url_list) ??
        first(image.video?.url_list) ??
        first(image.urls?.[0]?.url_list)
    }
  })
  // Image posts often have no playable address in the music block: Douyin
  // stores their background music as the detail's "video" stream instead
  // (an audio/mp4 asset). Fall back to it so plain galleries keep their sound.
  const background =
    first(music.play_url?.url_list) ??
    first(music.url_list) ??
    first(music.matched_pgc_sound?.play_url?.url_list) ??
    (images.length ? (first(video.play_addr?.url_list) ?? videos[0] ?? null) : null)
  const work = parseWork(value)
  const chapters = parseChapters(value.chapter_list, work.durationMs ?? 0)
  const chapterOverview = text(value.chapter_abstract).trim().slice(0, 2000)
  return {
    work,
    ...(articleCaption(value) ? { caption: articleCaption(value) } : {}),
    videos,
    images,
    music: background,
    ...(chapters.length ? { chapters } : {}),
    ...(chapterOverview ? { chapterOverview } : {}),
    danmaku: danmakuInfo(value, video)
  }
}
