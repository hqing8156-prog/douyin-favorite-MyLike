import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Locator,
  type Page
} from '@playwright/test'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readdirSync, existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import type { Command, QueueState } from '../../src/shared/contracts'
import { version } from '../../package.json'
import { CHANNEL, CHANGED, TOP_CONTROLS_VISIBILITY } from '../../src/shared/channels'
import { terminateApp } from '../helpers/terminate-app'
import { testTimeout } from '../helpers/test-timeout'

// Use the image decoder already bundled with Playwright; no application dependency.
const { PNG } = require(
  require.resolve('playwright-core/lib/utilsBundle', {
    paths: [require.resolve('playwright', { paths: [require.resolve('@playwright/test')] })]
  })
) as { PNG: { sync: { read(value: Buffer): { width: number; height: number; data: Buffer } } } }
function changedPixels(before: Buffer, after: Buffer): number {
  const a = PNG.sync.read(before),
    b = PNG.sync.read(after)
  expect({ width: b.width, height: b.height }).toEqual({ width: a.width, height: a.height })
  let changed = 0
  for (let i = 0; i < a.data.length; i += 4)
    if (a.data.subarray(i, i + 4).some((value, channel) => Math.abs(value - b.data[i + channel]!) > 4))
      changed++
  return changed / (a.width * a.height)
}

let app: ElectronApplication, page: Page, profile: string
// flower.mp4: MDN CC0 media sample; https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4
// portrait.webm: project-generated Canvas/MediaRecorder geometry sample. Fixtures are not distributed.
const workId = '7381234567890123456'

async function launch(heading = '喜欢') {
  app = await electron.launch({
    ...(process.env.MYLIKE_EXECUTABLE ? { executablePath: process.env.MYLIKE_EXECUTABLE } : {}),
    args: [
      ...(process.env.MYLIKE_EXECUTABLE ? [] : [process.cwd()]),
      ...(process.env.MYLIKE_TEST_DEVICE_SCALE_FACTOR
        ? ['--force-device-scale-factor=' + process.env.MYLIKE_TEST_DEVICE_SCALE_FACTOR]
        : [])
    ],
    env: { ...process.env, MYLIKE_HEADLESS: '1', MYLIKE_USER_DATA: profile },
    timeout: testTimeout(30_000)
  })
  page = await app.firstWindow()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false)
  )
  await expect(page.getByRole('heading', { name: heading })).toBeVisible()
}
async function invoke(command: Command, input: unknown = {}): Promise<any> {
  return page.evaluate(
    async ({ command, input }) => {
      const api = window.mylike as { invoke(command: string, input: unknown): Promise<any> }
      return api.invoke(command, input)
    },
    { command, input }
  )
}
/** Advance only this isolated main process to the application's own next-attempt time. */
async function advanceRecovery(accountId: string, operations?: string[]) {
  const waits = ((await invoke('snapshot')).data.recovery ?? []).filter(
    (state: any) => state.accountId === accountId && (!operations || operations.includes(state.operation))
  )
  expect(waits.length).toBeGreaterThan(0)
  const until = Math.max(...waits.map((state: any) => state.retryAt)) + 1
  await app.evaluate(
    ({ BrowserWindow }, { until, channel }) => {
      const globals = globalThis as any
      globals.__recoveryBaseNow ??= Date.now.bind(Date)
      const realNow = globals.__recoveryBaseNow as () => number
      const offset = until - realNow()
      Date.now = () => realNow() + offset
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))
        ?.webContents.send(channel)
    },
    { until, channel: CHANGED }
  )
  await expect
    .poll(
      async () =>
        ((await invoke('snapshot')).data.recovery ?? []).filter(
          (state: any) =>
            state.accountId === accountId && (!operations || operations.includes(state.operation))
        ).length
    )
    .toBe(0)
}

async function screenshot(path: string) {
  // A never-shown Windows window may have no compositor frame, or return an old one.
  const windowId = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!.id
  )
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), windowId)
  try {
    await page.screenshot({ path, animations: 'disabled', timeout: 10_000 })
    const native = await app.evaluate(async ({ BrowserWindow }, id) => {
      const win = BrowserWindow.fromId(id)!
      return win.webContents.getZoomFactor() === 1
        ? null
        : (await win.webContents.capturePage()).toPNG().toString('base64')
    }, windowId)
    if (native) writeFileSync(path, Buffer.from(native, 'base64'))
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.hide(), windowId)
  }
}
async function chooseOption(label: string, option: string) {
  await page.getByRole('combobox', { name: label, exact: true }).click()
  await page.getByRole('option', { name: option, exact: true }).click()
}
function taskMessage(_card: Locator) {
  return page.getByRole('region', { name: '账号状态' }).locator('.connection-copy')
}
function taskButton(card: Locator, name: string | RegExp) {
  return card.getByRole('button', { name: typeof name === 'string' ? name : '向下采集', exact: true })
}
async function addAccount() {
  await page.getByRole('button', { name: '添加抖音账号', exact: true }).click()
  await page.getByRole('textbox', { name: '账号名称' }).fill('我的测试账号')
  await page.getByRole('button', { name: '创建账号' }).click()
  await expect(page.getByLabel('当前账号')).toBeVisible()
  return (await invoke('snapshot')).data.activeAccountId as string
}
async function remoteChallenge(accountId: string, mode: 'visible' | 'hidden' | 'none') {
  await app.evaluate(
    async ({ BrowserWindow, session }, { accountId, mode }) => {
      const win = BrowserWindow.getAllWindows().find(
        (win) => win.webContents.session === session.fromPartition(`persist:mylike-${accountId}`)
      )!
      await win.webContents.executeJavaScript(`(() => {
      document.querySelector('#secsdk-Captcha-container')?.remove();
      if (${JSON.stringify(mode)} !== 'none') {
        const node = document.createElement('div'); node.id = 'secsdk-Captcha-container';
        node.textContent = '请拖动滑块完成安全验证';
        node.style.cssText = 'position:fixed;left:30px;top:30px;width:350px;height:200px;background:white;z-index:99999;' +
          (${JSON.stringify(mode)} === 'hidden' ? 'display:none' : '');
        document.body.append(node);
      }
      const caption = document.createElement('p'); caption.textContent = '用户文案：安全验证教学'; document.body.append(caption);
      history.replaceState(null, '', '/user/self?showTab=like&verifyFp=normal-fingerprint');
    })()`)
    },
    { accountId, mode }
  )
}
async function closeRemoteWindow(accountId: string) {
  await app.evaluate(({ BrowserWindow, session }, accountId) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.session === session.fromPartition(`persist:mylike-${accountId}`))!
      .close()
  }, accountId)
}
async function installPlatform(accountId: string, slow?: 'identity' | 'page') {
  await app.evaluate(
    async ({ session }, { accountId, slow, workId }) => {
      const calls: string[] = []
      ;(globalThis as any).__mylikeTestCalls = calls
      await session.fromPartition(`persist:mylike-${accountId}`).protocol.handle('https', async (request) => {
        const url = new URL(request.url)
        calls.push(request.url)
        if (url.pathname === '/fixture-delayed-resource') {
          await new Promise<void>((resolve) => {
            ;(globalThis as any).__releaseLoginResource = resolve
          })
          return new Response('image unavailable', { status: 404 })
        }
        const sdkWrapper =
          'const originalFetch = window.fetch.bind(window); window.fetch = (input, options) => { const url = new URL(input); url.searchParams.set("_fixture_sdk", "page-main-world"); return originalFetch(url, options); };'
        if (url.pathname === '/fixture-delayed-sdk.js') {
          await new Promise<void>((resolve) => {
            ;(globalThis as any).__releasePageSdk = resolve
          })
          return new Response(sdkWrapper, { headers: { 'content-type': 'application/javascript' } })
        }
        if (url.pathname === '/user/self' || url.pathname === '/fixture-login-redirect') {
          if ((globalThis as any).__mylikeNavigationFailure === 'network') return Response.error()
          if ((globalThis as any).__mylikeNavigationFailure === 'http')
            return new Response('<html><body>Unavailable</body></html>', {
              status: 503,
              headers: { 'content-type': 'text/html' }
            })
          if ((globalThis as any).__mylikeNavigationFailure === 'challenge')
            return new Response(
              '<html><body><div id="secsdk-Captcha-container" style="width:350px;height:200px">请拖动滑块完成安全验证</div></body></html>',
              { status: 403, headers: { 'content-type': 'text/html; charset=utf-8' } }
            )
          if (slow === 'page')
            await new Promise<void>((resolve) => {
              ;(globalThis as any).__mylikeReleasePage = resolve
            })
          return new Response(
            `<!doctype html><html><head>${(globalThis as any).__mylikeSlowPageSdk ? '<script async src="/fixture-delayed-sdk.js"></script>' : `<script>${sdkWrapper}</script>`}</head><body>受控抖音测试页；不连接真实账号。
        ${(globalThis as any).__mylikeLoginMarkup ?? ''}
        ${(globalThis as any).__mylikeSlowLoginResource ? '<img src="/fixture-delayed-resource">' : ''}
        ${(globalThis as any).__mylikeRedirectLogin && url.pathname === '/user/self' ? '<script>location.replace("/fixture-login-redirect")</script>' : ''}
        </body></html>`,
            { headers: { 'content-type': 'text/html; charset=utf-8' } }
          )
        }
        let body: unknown
        if (url.pathname.startsWith('/video/'))
          return new Response('<html><body>受控作品原页；没有真实评论操作。</body></html>', {
            headers: { 'content-type': 'text/html; charset=utf-8' }
          })
        if (url.pathname.includes('/profile/self/')) {
          if (slow === 'identity') await new Promise((resolve) => setTimeout(resolve, 25_000))
          if ((globalThis as any).__mylikeSlowFirstIdentity) {
            ;(globalThis as any).__mylikeSlowFirstIdentity = false
            await new Promise((resolve) => setTimeout(resolve, (globalThis as any).__identityDelayMs ?? 1500))
          }
          body = { status_code: 0, user: { sec_uid: 'MS4wLjAB_fixture_identity_1', nickname: '测试用户' } }
          if ((globalThis as any).__mylikeOtherIdentity)
            body = { status_code: 0, user: { sec_uid: 'MS4wLjAB_fixture_identity_2', nickname: '其他用户' } }
          if ((globalThis as any).__mylikeAuthLost) body = { status_code: 0, user: {} }
          if ((globalThis as any).__mylikeIdentityRejected) body = { status_code: 8 }
        } else if (url.pathname.includes('/aweme/favorite/')) {
          if ((globalThis as any).__mylikeLikesBare)
            return Response.json({
              status_code: 0,
              extra: { logid: 'SECRET_TRACE' },
              log_pb: { impr_id: 'PRIVATE_TRACE' }
            })
          if (url.searchParams.get('max_cursor') === (globalThis as any).__mylikeHoldLikesAt)
            await new Promise<void>((resolve) => {
              ;(globalThis as any).__mylikeReleaseLikes = resolve
            })
          const challenge = (globalThis as any).__mylikeChallengeResponse
          if (challenge === 'html')
            return new Response('<html>安全验证</html>', { headers: { 'content-type': 'text/html' } })
          if (challenge === 'json') return new Response('{"status_code":9,"status_msg":"请完成安全验证"}')
          if (challenge === 'empty') return new Response('')
          if ((globalThis as any).__mylikeRateLimited) return new Response('{}', { status: 429 })
          body =
            url.searchParams.get('max_cursor') !== '7381234567890123459'
              ? {
                  status_code: 0,
                  aweme_list: [
                    {
                      aweme_id: workId,
                      desc: '测试视频：喜欢的日常',
                      create_time: 1_700_000_000,
                      author: { nickname: '测试作者' }
                    }
                  ],
                  max_cursor:
                    url.searchParams.get('max_cursor') === '0'
                      ? '7381234567890123457'
                      : '7381234567890123459',
                  has_more: 1
                }
              : { status_code: 0, aweme_list: [], max_cursor: '0', has_more: 0 }
          if ((globalThis as any).__mylikeLongCollection || (globalThis as any).__mylikeReplayCollection)
            body = {
              status_code: 0,
              aweme_list: [
                {
                  aweme_id: (globalThis as any).__mylikeReplayCollection
                    ? workId
                    : String(BigInt(workId) + BigInt(url.searchParams.get('max_cursor')!)),
                  desc: url.searchParams.get('max_cursor') === '0' ? '测试视频：喜欢的日常' : '后续采集作品',
                  create_time: 1_700_000_000 - Number(BigInt(url.searchParams.get('max_cursor')!) % 100000n),
                  author: { nickname: '测试作者' }
                }
              ],
              max_cursor: String(BigInt(url.searchParams.get('max_cursor')!) + 1n),
              has_more: 1
            }
          if ((globalThis as any).__mylikeEndCollection)
            body = { status_code: 0, aweme_list: [], max_cursor: '0', has_more: 0 }
          if ((globalThis as any).__mylikeQueueWorks)
            body = {
              status_code: 0,
              aweme_list: ((globalThis as any).__mylikeQueueWorks as string[]).map((id, i) => ({
                aweme_id: id,
                desc: (globalThis as any).__mylikeLongCaption || `队列作品 ${i + 1}`,
                create_time: 1700000000 + i,
                author: { nickname: '测试作者' },
                ...((globalThis as any).__mylikeArticle
                  ? {
                      video: { cover: { url_list: ['https://fixture.douyinpic.com/cover.svg'] } },
                      article_info: JSON.stringify({
                        article_title: `队列作品 ${i + 1}`,
                        article_content: JSON.stringify({
                          markdown:
                            '![](https://fixture.douyinpic.com/1.svg)\n\n' +
                            '# 一 · 时代背景\n\n' +
                            '所有政权的长期统治，<br/>都离不开稳定的经济基础。<br/>\n\n' +
                            '长文测试段落。\n\n'.repeat(150)
                        })
                      })
                    }
                  : {})
              })),
              max_cursor: '0',
              has_more: 0
            }
          if ((globalThis as any).__mylikeLikedPages) {
            const entry = (globalThis as any).__mylikeLikedPages[url.searchParams.get('max_cursor')!]
            body = Array.isArray(entry) ? (entry.length > 1 ? entry.shift() : entry[0]) : entry
          }
        } else if (
          url.pathname.includes('/aweme/listcollection/') ||
          url.pathname.includes('/collects/list/') ||
          url.pathname.includes('/collects/video/list/')
        ) {
          const globals = globalThis as any
          const parameters =
            request.method === 'POST' ? new URLSearchParams(await request.text()) : url.searchParams
          const cursor = parameters.get('cursor') ?? '0'
          globals.__favoriteRequests ??= []
          globals.__favoriteRequests.push({
            path: url.pathname,
            method: request.method,
            cursor,
            folderId: parameters.get('collects_id'),
            count: parameters.get('count'),
            version: url.searchParams.get('version_code'),
            referrer: request.referrer,
            csrf: request.headers.get('x-secsdk-csrf-token'),
            sdk: url.searchParams.get('_fixture_sdk')
          })
          if (globals.__favoriteChallengeFolder && url.pathname.includes('/collects/list/'))
            return new Response('<html>安全验证</html>')
          const favoriteScope = url.pathname.includes('/aweme/listcollection/')
            ? 'favorites'
            : url.pathname.includes('/collects/video/list/')
              ? 'folderItems'
              : 'folders'
          if (globals.__favoriteRateLimited || globals.__favoriteRateLimitedScope === favoriteScope)
            return new Response('{}', { status: 429 })
          if (globals.__favoriteNetworkFailure) return Response.error()
          if (globals.__favoriteBareAt === favoriteScope)
            return Response.json({ status_code: 0, extra: { logid: 'SECRET_TRACE' } })
          if (globals.__favoriteRiskCode)
            return Response.json({ status_code: 8, status_msg: 'SECRET_MESSAGE' })
          if (globals.__favoriteMalformedList && url.pathname.includes('/aweme/listcollection/'))
            return Response.json({ status_code: 0, has_more: 1, cursor: '9' })
          const ids = [workId, String(BigInt(workId) + 10n), String(BigInt(workId) + 11n)]
          const items = (indexes: number[]) =>
            indexes.map((index) => ({
              aweme_id: ids[index],
              desc: '收藏作品 ' + (index + 1),
              create_time: 1700000000 + index,
              author: { nickname: '收藏作者' }
            }))
          if (globals.__favoriteReplayPage && url.pathname.includes('/aweme/listcollection/'))
            body = {
              status_code: 0,
              aweme_list: items([0]),
              cursor: String(BigInt(cursor) + 1n),
              has_more: 1
            }
          else if (url.pathname.includes('/aweme/listcollection/'))
            body = {
              status_code: 0,
              aweme_list: [
                ...(globals.__favoriteHeadNew && cursor === '0'
                  ? [{ aweme_id: '7381234567890999999', desc: '新增收藏', create_time: 1800000000 }]
                  : []),
                ...items(cursor === '0' ? [0, 1] : [2])
              ],
              cursor: cursor === '0' ? '9007199254740993988' : '0',
              has_more: cursor === '0' ? 1 : 0
            }
          else if (url.pathname.includes('/collects/video/list/')) {
            if (globals.__favoriteHold && cursor === '9007199254740993977')
              await new Promise<void>((resolve) => {
                globals.__releaseFavorite = resolve
              })
            const first = parameters.get('collects_id') === '9007199254740993999'
            body = globals.__favoriteEmptyFolderItems
              ? { status_code: 0, aweme_list: [], cursor: '0', has_more: 0 }
              : {
                  status_code: 0,
                  aweme_list: items(first ? (cursor === '0' ? [0] : [1]) : [2]),
                  cursor: first && cursor === '0' ? '9007199254740993977' : '0',
                  has_more: first && cursor === '0' ? 1 : 0
                }
            if (!globals.__favoriteEmptyFolderItems && globals.__favoriteBrokenFolder && first)
              body = { status_code: 0, cursor: '9', has_more: 1 }
            if (!globals.__favoriteEmptyFolderItems && globals.__favoriteBadRows && first && cursor !== '0')
              (body as any).aweme_list.push(null)
            if (globals.__favoriteNullTerminals && !first)
              body = {
                status_code: 0,
                cursor: '0',
                has_more: 0,
                ...(parameters.get('collects_id') === '8' ? { aweme_list: null } : {})
              }
          } else if (globals.__favoriteNullTerminals)
            body = {
              status_code: 0,
              collects_list: [
                { collects_id: '9007199254740993999', collects_name: '旅行', aweme_count: 2 },
                { collects_id: '8', collects_name: '空收藏夹', aweme_count: 0 },
                { collects_id: '9', collects_name: '另一个空收藏夹', aweme_count: 0 }
              ],
              cursor: '0',
              has_more: 0
            }
          else if (globals.__favoriteWriteFixture)
            body = {
              status_code: 0,
              collects_list: [
                {
                  collects_id_str: '9007199254740993999',
                  collects_name: '旅行',
                  total_number: 12,
                  status: 0
                },
                { collects_id_str: '8', collects_name: '音乐', total_number: 0, status: 1 },
                ...(globals.__favoriteCreatedFolders ?? [])
              ],
              cursor: '0',
              has_more: 0
            }
          else
            body = {
              status_code: 0,
              collects_list:
                cursor === '0'
                  ? [{ collects_id: '9007199254740993999', collects_name: '旅行', aweme_count: 2 }]
                  : [{ collects_id: '8', collects_name: '音乐', aweme_count: 1 }],
              cursor: cursor === '0' ? '9' : '0',
              has_more: cursor === '0' ? 1 : 0
            }
        } else if (url.pathname.includes('/aweme/v1/web/comment/list/reply/')) {
          const globals = globalThis as any
          globals.__commentRequests ??= []
          globals.__commentRequests.push({
            path: url.pathname,
            cursor: url.searchParams.get('cursor'),
            commentId: url.searchParams.get('comment_id'),
            referrer: request.referrer,
            msToken: url.searchParams.get('msToken'),
            sdk: url.searchParams.get('_fixture_sdk')
          })
          body = {
            status_code: 0,
            comments: [
              {
                cid: '9002',
                aweme_id: url.searchParams.get('item_id'),
                text: '测试回复',
                user: { nickname: '回复用户' }
              }
            ],
            cursor: '0',
            has_more: 0
          }
        } else if (url.pathname.includes('/aweme/v1/web/comment/list/')) {
          const globals = globalThis as any
          globals.__commentRequests ??= []
          globals.__commentRequests.push({
            path: url.pathname,
            cursor: url.searchParams.get('cursor'),
            awemeId: url.searchParams.get('aweme_id'),
            referrer: request.referrer,
            msToken: url.searchParams.get('msToken'),
            sdk: url.searchParams.get('_fixture_sdk')
          })
          body = {
            status_code: 0,
            comments: [
              {
                cid: '9001',
                aweme_id: url.searchParams.get('aweme_id'),
                text: '这是测试评论',
                user: { nickname: '评论用户' },
                image_list: [{ url_list: ['https://fixture.douyinpic.com/1.svg'] }],
                reply_comment_total: 1
              }
            ],
            cursor: '0',
            has_more: 0
          }
        } else if (url.pathname.includes('/aweme/detail/')) {
          const detailId = url.searchParams.get('aweme_id') ?? workId
          if (
            (globalThis as any).__mylikeCoverRefreshNeedsCaptcha === detailId &&
            !(globalThis as any).__mylikeCaptchaSolved
          )
            return new Response('<html><body>请完成安全验证</body></html>', {
              headers: { 'content-type': 'text/html; charset=utf-8' }
            })
          if ((globalThis as any).__mylikeHoldDetailOnce === detailId) {
            ;(globalThis as any).__mylikeHoldDetailOnce = null
            await new Promise<void>((resolve) => {
              ;(globalThis as any).__releaseHeldDetail = resolve
            })
          }
          if ((globalThis as any).__mylikeDelayDetail === detailId)
            await new Promise((resolve) =>
              setTimeout(resolve, (globalThis as any).__mylikeDetailDelayMs ?? 2000)
            )
          body = {
            status_code: 0,
            aweme_detail: {
              aweme_id: detailId,
              collect_stat: (globalThis as any).__favoriteCollectedWorks?.includes(detailId) ? 1 : 0,
              desc:
                (globalThis as any).__mylikeLongCaption ||
                (() => {
                  const queueWorks = (globalThis as any).__mylikeQueueWorks as string[] | undefined
                  const index = queueWorks?.indexOf(detailId) ?? -1
                  return index >= 0 ? `队列作品 ${index + 1}` : '测试视频：喜欢的日常'
                })(),
              create_time: 1_700_000_000,
              author: { nickname: '测试作者' },
              video: {
                play_addr_h264: { url_list: [`https://fixture.douyinvod.com/video-${detailId}.mp4`] }
              },
              ...((globalThis as any).__mylikeArticle
                ? {
                    video: {
                      play_addr_h264: { url_list: [`https://fixture.douyinvod.com/video-${detailId}.mp4`] },
                      cover: { url_list: ['https://fixture.douyinpic.com/cover.svg'] }
                    },
                    article_info: JSON.stringify({
                      article_title: `队列作品 ${
                        Math.max(
                          0,
                          ((globalThis as any).__mylikeQueueWorks as string[] | undefined)?.indexOf(
                            detailId
                          ) ?? 0
                        ) + 1
                      }`,
                      article_content: JSON.stringify({
                        markdown:
                          '![](https://fixture.douyinpic.com/1.svg)\n\n' +
                          '# 一 · 时代背景\n\n' +
                          '所有政权的长期统治，<br/>都离不开稳定的经济基础。<br/>\n\n' +
                          '长文测试段落。\n\n'.repeat(150)
                      })
                    })
                  }
                : {}),
              ...((globalThis as any).__mylikeGallery
                ? {
                    images: Array.from(
                      { length: (globalThis as any).__mylikeGalleryImageCount ?? 2 },
                      (_, index) =>
                        (index === 0 || (globalThis as any).__mylikeGalleryAllLive) &&
                        !(globalThis as any).__mylikeGalleryNoLive
                          ? {
                              url_list: [
                                (globalThis as any).__mylikeMissingPhoto
                                  ? 'https://fixture.douyinpic.com/missing.svg'
                                  : `https://fixture.douyinpic.com/${(index % 2) + 1}.svg`
                              ],
                              video: {
                                play_addr: {
                                  url_list: [
                                    (globalThis as any).__mylikeMissingPhoto
                                      ? 'https://fixture.douyinvod.com/missing.mp4'
                                      : `https://fixture.douyinvod.com/live${index === 0 ? '' : `-${index}`}.mp4`
                                  ]
                                }
                              }
                            }
                          : { url_list: [`https://fixture.douyinpic.com/${(index % 2) + 1}.svg`] }
                    ),
                    music: { play_url: { url_list: ['https://sf11-cdn-tos.douyinstatic.com/music.mp4'] } }
                  }
                : {})
            }
          }
          if ((globalThis as any).__favoriteUnavailableDetail === detailId)
            body = {
              status_code: 0,
              aweme_detail: null,
              filter_detail: { aweme_id: detailId, filter_reason: 'core_dep', detail_msg: '' }
            }
          if ((globalThis as any).__favoriteWithheldDetail === detailId)
            body = { status_code: 0, aweme_detail: null }
        } else if (
          ['/aweme/collect/', '/collects/video/move/', '/collects/maintain/'].some((path) =>
            url.pathname.includes(path)
          )
        ) {
          const globals = globalThis as any
          const form = new URLSearchParams(await request.text())
          const operation = url.pathname.includes('/aweme/collect/')
            ? form.get('action') === '0'
              ? 'favoriteRemove'
              : 'favoriteAdd'
            : url.pathname.includes('/video/move/')
              ? url.searchParams.has('from_collects_id')
                ? 'favoriteFolderRemove'
                : 'favoriteFolderAdd'
              : 'favoriteFolderCreate'
          ;(globals.__favoriteWrites ??= []).push({
            operation,
            method: request.method,
            params: Object.fromEntries(url.searchParams),
            body: Object.fromEntries(form)
          })
          if (globals.__favoriteWriteFailure === operation) return new Response('')
          if (globals.__favoriteWriteHold === operation)
            await new Promise<void>((resolve) => {
              globals.__releaseFavoriteWrite = resolve
            })
          if (operation === 'favoriteAdd')
            (globals.__favoriteCollectedWorks ??= []).push(form.get('aweme_id'))
          if (operation === 'favoriteRemove')
            globals.__favoriteCollectedWorks = (globals.__favoriteCollectedWorks ?? []).filter(
              (id: string) => id !== form.get('aweme_id')
            )
          body = { status_code: 0 }
          if (operation === 'favoriteFolderCreate') {
            const folder = {
              collects_id_str: '9',
              collects_name: url.searchParams.get('collects_name'),
              total_number: 0,
              status: url.searchParams.get('secret') === '1' ? 0 : 1
            }
            ;(globals.__favoriteCreatedFolders ??= []).push(folder)
            body = { status_code: 0, collects_info: folder }
          }
        } else if (url.pathname.includes('/commit/item/digg/')) {
          ;(globalThis as any).__mylikeUnlikeCount = ((globalThis as any).__mylikeUnlikeCount ?? 0) + 1
          ;(globalThis as any).__mylikeUnlikeBody = await request.text()
          if ((globalThis as any).__mylikeHoldUnlike)
            await new Promise<void>((resolve) => {
              ;(globalThis as any).__mylikeReleaseUnlike = resolve
            })
          body = { status_code: 0 }
        } else return new Response('not found', { status: 404 })
        return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
      })
    },
    { accountId, slow, workId }
  )
}

async function installMedia(portrait = false) {
  // Read the fixture inside the main process: shipping a megabyte through CDP on
  // every relaunch used to cost ~10s per call and ate most of a test's budget.
  const file = resolve(process.cwd(), 'tests/fixtures', portrait ? 'portrait.webm' : 'flower.mp4')
  await app.evaluate(
    async ({ session }, { file, portrait }) => {
      const { readFileSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs')
      const data = new Uint8Array(readFileSync(file))
      await session.fromPartition('persist:mylike-ui').protocol.handle('https', async (request) => {
        ;((globalThis as any).__mediaRequests ??= []).push(request.url)
        const delay = (globalThis as any).__mediaResponseDelayMs ?? 0
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
        if (request.url.endsWith('/missing.svg') || request.url.endsWith('/missing.mp4'))
          return new Response('', { status: 404 })
        if ((globalThis as any).__mylikeHoldMediaOnce === request.url) {
          ;(globalThis as any).__mylikeHoldMediaOnce = null
          await new Promise<void>((resolve) => {
            ;(globalThis as any).__releaseHeldMedia = resolve
          })
        }
        if (request.url.endsWith('.svg'))
          return new Response(
            portrait
              ? '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920"><rect width="1080" height="1920" fill="#152035"/><rect x="20" y="20" width="1040" height="1880" fill="none" stroke="#ff6683" stroke-width="16"/><circle cx="540" cy="960" r="300" fill="none" stroke="#6fd9c7" stroke-width="16"/></svg>'
              : '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="960"><rect width="640" height="960" fill="#d4b8b1"/></svg>',
            { headers: { 'content-type': 'image/svg+xml' } }
          )
        const range = request.headers.get('range'),
          match = range?.match(/^bytes=(\d*)-(\d*)$/)
        const headers: Record<string, string> = {
          'content-type': portrait ? 'video/webm' : 'video/mp4',
          'accept-ranges': 'bytes'
        }
        if (!match) {
          headers['content-length'] = String(data.length)
          return new Response(data, { headers })
        }
        const start = match[1] ? Number(match[1]) : Math.max(0, data.length - Number(match[2])),
          end = match[2] && match[1] ? Math.min(data.length - 1, Number(match[2])) : data.length - 1
        if (start > end || start >= data.length)
          return new Response(null, { status: 416, headers: { 'content-range': `bytes */${data.length}` } })
        headers['content-range'] = `bytes ${start}-${end}/${data.length}`
        headers['content-length'] = String(end - start + 1)
        return new Response(data.slice(start, end + 1), { status: 206, headers })
      })
    },
    { file, portrait }
  )
}

/** True when the application already stored the image behind a cover URL. */
async function coverCached(url: string): Promise<boolean> {
  return app.evaluate(({ app }, url) => {
    const { createHash } = process.getBuiltinModule('node:crypto') as typeof import('node:crypto')
    const { existsSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs')
    const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
    const parsed = new URL(url),
      kept = ['sh', 'sc']
        .filter((name) => parsed.searchParams.has(name))
        .map((name) => `${name}=${parsed.searchParams.get(name)}`)
        .join('&'),
      key = `${parsed.protocol}//${parsed.host}${parsed.pathname}${kept ? `?${kept}` : ''}`,
      hash = createHash('sha256').update(key).digest('hex')
    return ['.jpg', '.png', '.gif', '.webp', '.avif', '.svg', '.img'].some((extension) =>
      existsSync(join(app.getPath('userData'), 'covers', hash + extension))
    )
  }, url)
}

async function prepareQueue(count = 3, gallery = false, portrait = false, caption = '') {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await installMedia(portrait)
  const ids = Array.from({ length: count }, (_, i) => String(BigInt(workId) + BigInt(i)))
  await app.evaluate(
    (_electron, { ids, gallery, caption }) => {
      ;(globalThis as any).__mylikeQueueWorks = ids
      ;(globalThis as any).__mylikeGallery = gallery
      ;(globalThis as any).__mylikeLongCaption = caption
    },
    { ids, gallery, caption }
  )
  expect((await invoke('collectPage', { accountId, continue: false })).ok).toBe(true)
  await expect(page.locator('.list-caption')).toContainText(`${count} 条内容`)
  return { accountId, ids }
}
/** 文字作品默认是单页（一长条滚动）；Folio 原版阅读器的测试先在偏好里切到双页。 */
async function useDoublePageText() {
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, textDisplay: 'double' } })
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.textDisplay)
    .toBe('double')
}
test('downloads selected liked videos to the configured directory', async () => {
  test.setTimeout(testTimeout(90_000))
  const { ids } = await prepareQueue(3)
  const directory = join(profile, 'downloads')
  expect((await invoke('appPreferences', { preferences: { downloadPath: directory } })).ok).toBe(true)
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  const selectedTitles = await Promise.all(
    [0, 1].map((index) => page.locator('.work-card').nth(index).getAttribute('title'))
  )
  await page.locator('.work-select').nth(0).check()
  await page.locator('.work-select').nth(1).check()
  await page.getByRole('button', { name: '导出所选内容', exact: true }).click()
  await expect(page.locator('.notice[role="status"]')).toContainText('批量导出完成：成功 2/2 条作品')
  const expectedFiles = selectedTitles.map((title) => {
    const index = Number(title?.match(/\d+$/)?.[0])
    return `${title}-${ids[index - 1]}.mp4`
  })
  expect(readdirSync(directory).sort()).toEqual(expectedFiles.sort())
})
test('exports selected gallery works with live photos as videos', async () => {
  const { ids } = await prepareQueue(1, true)
  const directory = join(profile, 'gallery-downloads')
  expect((await invoke('appPreferences', { preferences: { downloadPath: directory } })).ok).toBe(true)
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.locator('.work-select').nth(0).check()
  await page.getByRole('button', { name: '导出所选内容', exact: true }).click()
  await expect(page.locator('.notice[role="status"]')).toContainText('批量导出完成：成功 1/1 条作品')
  const folders = readdirSync(directory)
  expect(folders).toEqual([`队列作品 1-${ids[0]}`])
  const images = readdirSync(join(directory, folders[0]!)).sort()
  expect(images).toEqual(['01.mp4', '02.svg'])
})
test('downloads a live photo work from the player as its live video', async () => {
  test.setTimeout(testTimeout(60_000))
  const { ids } = await prepareQueue(1, true)
  const directory = join(profile, 'player-live-downloads')
  expect((await invoke('appPreferences', { preferences: { downloadPath: directory } })).ok).toBe(true)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await page.getByRole('button', { name: '导出当前作品', exact: true }).click()
  await expect(page.getByRole('button', { name: /^已导出：/ })).toBeVisible()
  const folders = readdirSync(directory)
  expect(folders).toEqual([`队列作品 1-${ids[0]}`])
  const saved = readdirSync(join(directory, folders[0]!)).sort()
  expect(saved).toEqual(['01.mp4', '02.svg'])
  expect(
    readFileSync(join(directory, folders[0]!, '01.mp4'))
      .subarray(4, 8)
      .toString()
  ).toBe('ftyp')
})
test('exports selected text works as a PDF with embedded article images', async () => {
  const { ids } = await prepareQueue(1)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeArticle = true
  })
  const directory = join(profile, 'article-downloads')
  expect((await invoke('appPreferences', { preferences: { downloadPath: directory } })).ok).toBe(true)
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.locator('.work-select').nth(0).check()
  await page.getByRole('button', { name: '导出所选内容', exact: true }).click()
  await expect(page.locator('.notice[role="status"]')).toContainText('批量导出完成：成功 1/1 条作品')
  const [fileName] = readdirSync(directory)
  expect(fileName).toBe(`队列作品 1-${ids[0]}.pdf`)
  expect(readFileSync(join(directory, fileName!)).subarray(0, 4).toString()).toBe('%PDF')
  expect(await app.evaluate(() => (globalThis as any).__mediaRequests as string[])).toContain(
    'https://fixture.douyinpic.com/1.svg'
  )
})
test('exports every work in the selected favorite folder without selecting individual cards', async () => {
  const { accountId, ids } = await prepareQueue(3)
  const folder = (
    await invoke('favoriteFolderCreateLocal', {
      accountId,
      title: '待下载',
      private: false
    })
  ).data
  await invoke('favoriteFolderAddWorks', { accountId, addFolderIds: [folder.id], workIds: ids })
  const items = (await invoke('query', { accountId, source: 'favorites', folderId: folder.id })).data.items
  const directory = join(profile, 'selected-favorite-downloads')
  expect((await invoke('appPreferences', { preferences: { downloadPath: directory } })).ok).toBe(true)
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('3 条内容')
  await chooseOption('收藏夹筛选', '待下载 · 3')
  await expect(page.getByRole('button', { name: '下载此收藏夹', exact: true })).toBeEnabled()
  await expect(page.locator('.work-select')).toHaveCount(0)
  await page.getByRole('button', { name: '下载此收藏夹', exact: true }).click()
  await expect(page.locator('.notice[role="status"]')).toContainText('批量导出完成：成功 3/3 条作品')
  const folderDirectory = join(directory, '待下载')
  expect(readdirSync(directory)).toEqual(['待下载'])
  expect(readdirSync(folderDirectory).sort()).toEqual(
    items.map((item: any) => `${item.title}-${item.id}.mp4`).sort()
  )
})
test('downloads a favorite folder into a named folder with flat gallery images', async () => {
  test.setTimeout(testTimeout(60_000))
  const { accountId, ids } = await prepareQueue(1, true)
  const folder = (
    await invoke('favoriteFolderCreateLocal', {
      accountId,
      title: '考公',
      private: false
    })
  ).data
  await invoke('favoriteFolderAddWorks', { accountId, addFolderIds: [folder.id], workIds: ids })
  const directory = join(profile, 'favorite-gallery-downloads')
  expect((await invoke('appPreferences', { preferences: { downloadPath: directory } })).ok).toBe(true)
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await chooseOption('收藏夹筛选', '考公 · 1')
  await page.getByRole('button', { name: '下载此收藏夹', exact: true }).click()
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  await expect(page.getByRole('region', { name: '下载导出' })).toContainText('下载收藏夹「考公」')
  await expect(page.locator('.notice[role="status"]')).toContainText('批量导出完成：成功 1/1 条作品')
  const folderDirectory = join(directory, '考公')
  expect(readdirSync(directory)).toEqual(['考公'])
  expect(readdirSync(folderDirectory).sort()).toEqual([
    `队列作品 1-${ids[0]}_01.mp4`,
    `队列作品 1-${ids[0]}_02.svg`
  ])
})
test('omits the sequence suffix when a favorite folder gallery has one image', async () => {
  test.setTimeout(testTimeout(60_000))
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeGalleryImageCount = 1
  })
  try {
    const { accountId, ids } = await prepareQueue(1, true)
    const folder = (
      await invoke('favoriteFolderCreateLocal', {
        accountId,
        title: '考公',
        private: false
      })
    ).data
    await invoke('favoriteFolderAddWorks', { accountId, addFolderIds: [folder.id], workIds: ids })
    const directory = join(profile, 'favorite-single-gallery-downloads')
    expect((await invoke('appPreferences', { preferences: { downloadPath: directory } })).ok).toBe(true)
    await page.getByRole('button', { name: '收藏', exact: true }).click()
    await expect(page.locator('.list-caption')).toContainText('1 条内容')
    await chooseOption('收藏夹筛选', '考公 · 1')
    await page.getByRole('button', { name: '下载此收藏夹', exact: true }).click()
    await expect(page.locator('.notice[role="status"]')).toContainText('批量导出完成：成功 1/1 条作品')
    const folderDirectory = join(directory, '考公')
    expect(readdirSync(directory)).toEqual(['考公'])
    expect(readdirSync(folderDirectory)).toEqual([`队列作品 1-${ids[0]}.mp4`])
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__mylikeGalleryImageCount = undefined
    })
  }
})
test('pauses and resumes a favorite folder export from the task center', async () => {
  test.setTimeout(testTimeout(90_000))
  const { accountId, ids } = await prepareQueue(3)
  await app.evaluate((_electron, url) => {
    ;(globalThis as any).__mylikeHoldMediaOnce = url
  }, `https://fixture.douyinvod.com/video-${ids[0]}.mp4`)
  try {
    const folder = (
      await invoke('favoriteFolderCreateLocal', { accountId, title: '暂停测试', private: false })
    ).data
    await invoke('favoriteFolderAddWorks', { accountId, addFolderIds: [folder.id], workIds: ids })
    const directory = join(profile, 'favorite-pause-downloads')
    expect((await invoke('appPreferences', { preferences: { downloadPath: directory } })).ok).toBe(true)
    await page.getByRole('button', { name: '收藏', exact: true }).click()
    await expect(page.locator('.list-caption')).toContainText('3 条内容')
    await chooseOption('收藏夹筛选', '暂停测试 · 3')
    await page.getByRole('button', { name: '下载此收藏夹', exact: true }).click()
    await page.getByRole('button', { name: '连接与任务', exact: true }).click()
    const card = page.getByRole('region', { name: '下载导出' })
    await expect(card).toContainText('下载收藏夹「暂停测试」')
    await card.getByRole('button', { name: '暂停', exact: true }).click()
    await expect(card).toContainText('已暂停')
    await expect(card.getByRole('button', { name: '继续', exact: true })).toBeVisible()
    await card.getByRole('button', { name: '继续', exact: true }).click()
    await expect(card).toContainText('进行中')
    await app.evaluate(() => {
      ;(globalThis as any).__releaseHeldMedia?.()
    })
    await expect(page.locator('.notice[role="status"]')).toContainText('批量导出完成：成功 3/3 条作品')
    expect(readdirSync(join(directory, '暂停测试')).sort()).toEqual(
      ids.map((id) => `队列作品 ${ids.indexOf(id) + 1}-${id}.mp4`).sort()
    )
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__mylikeHoldMediaOnce = null
      ;(globalThis as any).__releaseHeldMedia?.()
    })
  }
})
test('cancels a favorite folder export from the task center', async () => {
  test.setTimeout(testTimeout(90_000))
  const { accountId, ids } = await prepareQueue(3)
  await app.evaluate((_electron, url) => {
    ;(globalThis as any).__mylikeHoldMediaOnce = url
  }, `https://fixture.douyinvod.com/video-${ids[0]}.mp4`)
  try {
    const folder = (
      await invoke('favoriteFolderCreateLocal', { accountId, title: '终止测试', private: false })
    ).data
    await invoke('favoriteFolderAddWorks', { accountId, addFolderIds: [folder.id], workIds: ids })
    const directory = join(profile, 'favorite-cancel-downloads')
    expect((await invoke('appPreferences', { preferences: { downloadPath: directory } })).ok).toBe(true)
    await page.getByRole('button', { name: '收藏', exact: true }).click()
    await expect(page.locator('.list-caption')).toContainText('3 条内容')
    await chooseOption('收藏夹筛选', '终止测试 · 3')
    await page.getByRole('button', { name: '下载此收藏夹', exact: true }).click()
    await page.getByRole('button', { name: '连接与任务', exact: true }).click()
    const card = page.getByRole('region', { name: '下载导出' })
    await expect(card).toContainText('下载收藏夹「终止测试」')
    await card.getByRole('button', { name: '终止', exact: true }).click()
    await expect(card).toContainText('已终止')
    await expect(page.locator('.notice[role="status"]')).toContainText('下载已终止')
    await page.waitForTimeout(1_000)
    const saved = existsSync(join(directory, '终止测试')) ? readdirSync(join(directory, '终止测试')) : []
    expect(saved.length).toBeLessThan(3)
    // The finished task card dismisses itself after a short delay.
    await expect(card).toHaveCount(0, { timeout: 12_000 })
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__mylikeHoldMediaOnce = null
      ;(globalThis as any).__releaseHeldMedia?.()
    })
  }
})
test('auto-retries failed favorite folder downloads and keeps the card on failure', async () => {
  test.setTimeout(testTimeout(90_000))
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeMissingPhoto = true
  })
  try {
    const { accountId, ids } = await prepareQueue(1, true)
    const folder = (
      await invoke('favoriteFolderCreateLocal', { accountId, title: '自动重试', private: false })
    ).data
    await invoke('favoriteFolderAddWorks', { accountId, addFolderIds: [folder.id], workIds: ids })
    const directory = join(profile, 'favorite-retry-downloads')
    expect((await invoke('appPreferences', { preferences: { downloadPath: directory } })).ok).toBe(true)
    await page.getByRole('button', { name: '收藏', exact: true }).click()
    await expect(page.locator('.list-caption')).toContainText('1 条内容')
    await chooseOption('收藏夹筛选', '自动重试 · 1')
    await page.getByRole('button', { name: '下载此收藏夹', exact: true }).click()
    await page.getByRole('button', { name: '连接与任务', exact: true }).click()
    const card = page.getByRole('region', { name: '下载导出' })
    await expect(card).toContainText('下载收藏夹「自动重试」')
    await expect(card).toContainText('1 条失败', { timeout: 30_000 })
    await expect(card.getByRole('button', { name: '重试失败项', exact: true })).toBeVisible()
    await page.waitForTimeout(9_000)
    await expect(card).toBeVisible()
    expect(
      await app.evaluate(
        () =>
          ((globalThis as any).__mediaRequests as string[]).filter((url) => url.endsWith('/missing.mp4'))
            .length
      )
    ).toBeGreaterThanOrEqual(3)
    await app.evaluate(() => {
      ;(globalThis as any).__mylikeMissingPhoto = false
    })
    await card.getByRole('button', { name: '重试失败项', exact: true }).click()
    await expect(page.locator('.notice[role="status"]')).toContainText('批量导出完成：成功 1/1 条作品')
    expect(readdirSync(join(directory, '自动重试')).sort()).toEqual([
      `队列作品 1-${ids[0]}_01.mp4`,
      `队列作品 1-${ids[0]}_02.svg`
    ])
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__mylikeMissingPhoto = false
    })
  }
})
test('adds selected liked works to a local favorite folder', async () => {
  const { accountId, ids } = await prepareQueue(3)
  const folder = (
    await invoke('favoriteFolderCreateLocal', {
      accountId,
      title: '从喜欢整理',
      private: false
    })
  ).data
  await invoke('favoriteFolderAddWorks', {
    accountId,
    addFolderIds: [folder.id],
    workIds: [ids[2]]
  })

  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.locator('.work-select').nth(0).check()
  await page.locator('.work-select').nth(1).check()
  await page.getByRole('button', { name: '添加到收藏夹', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: '添加到收藏夹', exact: true })
  const folderCheckbox = dialog.getByRole('checkbox', { name: `加入 ${folder.title}`, exact: true })
  await dialog.getByRole('button', { name: '搜索收藏夹', exact: true }).click()
  const search = dialog.getByRole('searchbox', { name: '搜索收藏夹名称', exact: true })
  await search.fill('不存在的收藏夹')
  await expect(dialog.getByText('没有找到匹配的收藏夹。', { exact: true })).toBeVisible()
  await search.fill(folder.title)
  await expect(dialog.getByText('已含 1/2 条', { exact: true })).toBeVisible()
  await expect(folderCheckbox).toBeEnabled()
  await expect(folderCheckbox).not.toBeChecked()
  await search.fill('')
  await dialog.getByRole('button', { name: '新建', exact: true }).click()
  await dialog.getByRole('textbox', { name: '新收藏夹名称', exact: true }).fill('临时收藏夹')
  await dialog.getByRole('button', { name: '取消新建收藏夹', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: '新收藏夹名称', exact: true })).toHaveCount(0)
  await dialog.getByRole('button', { name: '新建', exact: true }).click()
  await dialog.getByRole('textbox', { name: '新收藏夹名称', exact: true }).fill('从喜欢新建')
  await dialog.getByRole('button', { name: '创建并添加', exact: true }).click()
  const createdCheckbox = dialog.getByRole('checkbox', { name: '加入 从喜欢新建', exact: true })
  await expect(createdCheckbox).toBeChecked()
  await folderCheckbox.check()
  await expect(folderCheckbox).toBeChecked()
  await folderCheckbox.uncheck()
  await expect(folderCheckbox).not.toBeChecked()
  await folderCheckbox.check()
  await folderCheckbox.uncheck()
  await dialog.getByRole('button', { name: '添加 2 条作品', exact: true }).click()
  await expect(page.locator('.notice.success')).toContainText('新增 2 项收藏夹关联')
  const createdFolder = (await invoke('favoriteFolders', { accountId })).data.find(
    (item: any) => item.title === '从喜欢新建'
  )
  expect(createdFolder).toBeDefined()
  const memberships = (await invoke('favoriteFolderMemberships', { accountId, workIds: ids })).data
  expect(memberships).toHaveLength(2)
  expect(memberships).toContainEqual({ folderId: folder.id, count: 1 })
  expect(memberships).toContainEqual({ folderId: createdFolder.id, count: 2 })
})
test('marks a single selected work as already in its favorite folder', async () => {
  const { accountId, ids } = await prepareQueue(3)
  const folder = (
    await invoke('favoriteFolderCreateLocal', {
      accountId,
      title: '单条已存在',
      private: false
    })
  ).data
  await invoke('favoriteFolderAddWorks', { accountId, addFolderIds: [folder.id], workIds: ids })

  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.locator('.work-select').nth(0).check()
  await page.getByRole('button', { name: '添加到收藏夹', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: '添加到收藏夹', exact: true })
  await expect(dialog.getByText('已存在', { exact: true })).toBeVisible()
  await expect(dialog.locator('.favorite-folder-row').first()).toContainText(folder.title)
  const folderCheckbox = dialog.getByRole('checkbox', { name: `已存在 ${folder.title}`, exact: true })
  await expect(folderCheckbox).toBeVisible()
  await expect(folderCheckbox).toBeDisabled()
  await expect(folderCheckbox).not.toBeChecked()
  await dialog.getByRole('button', { name: '关闭添加到收藏夹', exact: true }).click()
})
test('keeps the batch folder order stable while checking and records recency only after submit', async () => {
  const { accountId, ids } = await prepareQueue(1)
  const travel = (await invoke('favoriteFolderCreateLocal', { accountId, title: '旅行', private: false }))
    .data
  const music = (await invoke('favoriteFolderCreateLocal', { accountId, title: '音乐', private: false })).data
  await page.evaluate(
    ({ accountId, folderId }) =>
      localStorage.setItem(
        `mylike:favoriteFolderVisits:${accountId}`,
        JSON.stringify({ [folderId]: Date.now() })
      ),
    { accountId, folderId: music.id }
  )

  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.locator('.work-select').nth(0).check()
  await page.getByRole('button', { name: '添加到收藏夹', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: '添加到收藏夹', exact: true })
  const rows = dialog.locator('.favorite-folder-row')
  await expect(rows.first()).toContainText('音乐')
  await dialog.getByRole('checkbox', { name: '加入 旅行', exact: true }).check()
  // Checking a folder must not record a visit or re-sort the list mid-dialog.
  await expect(rows.first()).toContainText('音乐')
  await dialog.getByRole('button', { name: '添加 1 条作品', exact: true }).click()
  await expect(page.locator('.notice.success')).toContainText('新增 1 项收藏夹关联')

  const visits = await page.evaluate(
    (id) => JSON.parse(localStorage.getItem(`mylike:favoriteFolderVisits:${id}`) ?? '{}'),
    accountId
  )
  expect(visits[travel.id]).toBeGreaterThan(visits[music.id])
  expect((await invoke('favoriteFolderMemberships', { accountId, workIds: ids })).data).toContainEqual({
    folderId: travel.id,
    count: 1
  })
})
async function readyVideo(expectedIndex?: number) {
  // A click can finish before queue IPC does. Match the intended track, rendered
  // queue position and decoded metadata together; an old ready video is insufficient.
  await expect
    .poll(
      async () => {
        const queue = (await invoke('snapshot')).data.playback as QueueState | null
        if (!queue || (expectedIndex !== undefined && queue.index !== expectedIndex)) return false
        return page.evaluate(({ index, total, work }) => {
          const videos = document.querySelectorAll('video'),
            video = videos[0]
          return (
            videos.length === 1 &&
            !!video &&
            document.querySelector('.player-queue-position')?.textContent === `${index + 1} / ${total}` &&
            (video.getAttribute('src') === `https://fixture.douyinvod.com/video-${work.id}.mp4` ||
              video.getAttribute('src') === 'https://fixture.douyinvod.com/live.mp4') &&
            video.readyState >= 2 &&
            Number.isFinite(video.duration) &&
            video.duration > 0 &&
            video.videoWidth > 0 &&
            video.videoHeight > 0
          )
        }, queue)
      },
      { message: `Expected decoded video for queue index ${expectedIndex ?? 'current'}` }
    )
    .toBe(true)
}
/** Freeze the current work at its start so playback cannot advance mid-test. */
async function pauseAtStart() {
  await page.locator('video').evaluate((node) => {
    const video = node as HTMLVideoElement
    video.pause()
    video.currentTime = 0
  })
}
async function seekVideo(position: number | { fromEnd: number }, play = false) {
  // Recheck metadata and seek in one renderer operation, avoiding a remount
  // between the ready check and currentTime assignment (duration would be NaN).
  await expect
    .poll(() =>
      page.locator('video').evaluateAll(
        (nodes, { position, play }) => {
          const video = nodes[0] as HTMLVideoElement | undefined
          if (
            nodes.length !== 1 ||
            !video ||
            video.readyState < 2 ||
            !Number.isFinite(video.duration) ||
            video.duration <= 0
          )
            return false
          video.currentTime = typeof position === 'number' ? position : video.duration - position.fromEnd
          if (play) void video.play()
          return true
        },
        { position, play }
      )
    )
    .toBe(true)
}
async function changeVideo(action: () => Promise<unknown>, expectedIndex: number) {
  const previous = await page.locator('video').elementHandle()
  expect(previous).not.toBeNull()
  try {
    await action()
    await expect.poll(() => previous!.evaluate((node) => !node.isConnected)).toBe(true)
    await readyVideo(expectedIndex)
  } finally {
    await previous?.dispose()
  }
}
async function delayPlaybackTransitions() {
  // Exercise both gaps deterministically: backend queue committed while the UI
  // still shows the old clip, and the new clip mounted before metadata arrives.
  await app.evaluate(({ ipcMain }, channel) => {
    const handler = (ipcMain as any)._invokeHandlers.get(channel)
    if (!handler) throw new Error('Missing test IPC handler')
    ;(globalThis as any).__mediaResponseDelayMs = 250
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, command, input) => {
      const result = await handler(event, command, input)
      if (['queueMove', 'queueEnd', 'queueReplay'].includes(command))
        await new Promise((resolve) => setTimeout(resolve, 750))
      return result
    })
  }, CHANNEL)
}

async function prepareScrollableLibrary(splitTypes = false) {
  const { accountId, ids } = await prepareQueue(145)
  await app.evaluate(
    ({ app }, { accountId, ids, splitTypes }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
      const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      try {
        db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;')
        db.prepare(
          'INSERT INTO saved_items(accountId,workId,firstSeen) SELECT accountId,workId,firstSeen FROM account_items WHERE accountId=?'
        ).run(accountId)
        // Name the columns explicitly: migrations add columns (for example
        // saved_folders.syncedAt), so a positional insert would break.
        const folder = db.prepare(
          'INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,?,?)'
        )
        folder.run(accountId, '9007199254740993999', '大收藏夹', 125, 'scroll-fixture')
        folder.run(accountId, '9007199254740993988', '小收藏夹', 7, 'scroll-fixture')
        const member = db.prepare('INSERT INTO saved_members VALUES(?,?,?,?)')
        for (const [index, id] of ids.entries()) {
          if (index < 125) member.run(accountId, '9007199254740993999', id, 'scroll-fixture')
          if (index < 7) member.run(accountId, '9007199254740993988', id, 'scroll-fixture')
          if (splitTypes && index % 2) db.prepare("UPDATE works SET mediaType='gallery' WHERE id=?").run(id)
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      } finally {
        db.close()
      }
    },
    { accountId, ids, splitTypes }
  )
  await app.evaluate(
    ({ ipcMain }, { channel, accountId }) => {
      const handler = (ipcMain as any)._invokeHandlers.get(channel)
      if (!handler) throw new Error('Missing test IPC handler')
      ;(globalThis as any).__libraryQueries = []
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, command, input) => {
        if (command !== 'query' || input?.accountId !== accountId) return handler(event, command, input)
        const row = { ...input, source: input.source ?? 'likes' }
        ;(globalThis as any).__libraryQueries.push(row)
        if (input.offset > 0 && (globalThis as any).__failLibraryMore)
          return { ok: false, error: { code: 'READ_FAILED', message: '受控下一页读取失败' } }
        const response = await handler(event, command, input)
        if (response.ok) row.ids = response.data.items.map((work: { id: string }) => work.id)
        if (
          input.offset === 60 &&
          row.source === 'likes' &&
          input.mediaType === 'all' &&
          (globalThis as any).__holdLibraryMore
        )
          await new Promise<void>((resolve) => {
            ;(globalThis as any).__releaseLibraryPage = resolve
          })
        return response
      })
    },
    { channel: CHANNEL, accountId }
  )
  await page.reload()
  await expect(page.locator('.list-caption')).toContainText('145 条内容')
  await expect(page.locator('.work-card').first()).toBeVisible()
  return { accountId, ids }
}

async function scrollLibraryToEnd() {
  await page.locator('.library-scroll').evaluate((node) => {
    node.scrollTop = node.scrollHeight
  })
}

test.beforeEach(async () => {
  profile = mkdtempSync(join(tmpdir(), 'mylike-e2e-'))
  await launch()
})
test.afterEach(async () => {
  await app?.close().catch(() => {})
  if (dirname(resolve(profile)) !== resolve(tmpdir()) || !basename(profile).startsWith('mylike-e2e-'))
    throw new Error('Unsafe test profile cleanup')
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

test('creates an isolated SQLite profile, persists accounts and theme, and loads without Node in UI', async ({}, info) => {
  const accountId = await addAccount()
  expect((await invoke('snapshot')).data.version).toBe(version)
  await screenshot(info.outputPath('library-dark.png'))
  expect(await page.evaluate(() => typeof (window as any).require)).toBe('undefined')
  expect(
    await page.evaluate(async () => (await navigator.permissions.query({ name: 'geolocation' })).state)
  ).toBe('denied')
  expect((await invoke('diagnostics')).data.sqlite).toMatch(/^3\./)
  await page.getByRole('button', { name: '切换主题' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await screenshot(info.outputPath('library-light.png'))
  console.log('Initial runtime metrics:', JSON.stringify((await invoke('diagnostics')).data))
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.activeAccountId).toBe(accountId)
  await expect(page.getByRole('combobox', { name: '当前账号', exact: true })).toContainText('我的测试账号')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
})

test('organizes favorite folders into cabinets with drawers, folder links and merged browsing', async () => {
  test.setTimeout(testTimeout(120_000))
  const { accountId, ids } = await prepareQueue(3)
  const upper = (await invoke('favoriteFolderCreateLocal', { accountId, title: '上肢', private: true })).data
  const lower = (await invoke('favoriteFolderCreateLocal', { accountId, title: '下肢', private: true })).data
  expect(
    (await invoke('favoriteFolderAddWorks', { accountId, addFolderIds: [upper.id], workIds: [ids[0]] })).ok
  ).toBe(true)
  expect(
    (
      await invoke('favoriteFolderAddWorks', {
        accountId,
        addFolderIds: [lower.id],
        workIds: [ids[1], ids[0]]
      })
    ).ok
  ).toBe(true)

  const core = (await invoke('favoriteFolderCreateLocal', { accountId, title: '核心', private: true })).data
  expect(
    (await invoke('favoriteFolderAddWorks', { accountId, addFolderIds: [core.id], workIds: [ids[2]] })).ok
  ).toBe(true)

  await page.getByRole('button', { name: '收藏柜', exact: true }).click()
  await expect(page.getByRole('heading', { name: '收藏柜', exact: true })).toBeVisible()
  await expect(page.getByText('还没有抽屉')).toBeVisible()
  await page.getByRole('button', { name: '新建抽屉', exact: true }).click()
  await page.getByRole('combobox', { name: '选择已有收藏夹作为抽屉', exact: true }).click()
  await page.getByRole('option').filter({ hasText: '核心' }).click()
  await page.getByRole('button', { name: '创建抽屉', exact: true }).click()
  await expect(page.locator('.notice[role="status"]')).toContainText('已新建抽屉“核心”')
  const drawerCard = page.getByRole('button', { name: '打开抽屉 核心' })
  await expect(drawerCard).toContainText('0 个收藏夹 · 共 1 条')
  await drawerCard.click()
  await expect(page.getByRole('heading', { name: '核心', exact: true })).toBeVisible()
  // A drawer holding only videos shows only the “视频” block, not 全部内容 / 图集 / 文字.
  await expect(page.locator('.cabinet-filter-bar .segmented button')).toHaveCount(1)
  await expect(
    page.locator('.cabinet-filter-bar .segmented button', { hasText: '视频' })
  ).toBeVisible()
  await expect(page.getByRole('button', { name: '图集', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '文字', exact: true })).toHaveCount(0)
  expect(
    await page.evaluate(() => {
      const header = document.querySelector('.page-header')!
      const heading = header.querySelector('h1')!
      const style = getComputedStyle(header)
      return {
        inset: Math.abs(
          Math.round(
            heading.getBoundingClientRect().left -
              header.getBoundingClientRect().left -
              parseFloat(style.paddingLeft)
          )
        ),
        fontSize: getComputedStyle(heading).fontSize
      }
    })
  ).toEqual({ inset: 0, fontSize: '22px' })
  await page.getByRole('button', { name: '收藏柜', exact: true }).click()
  await expect(page.getByRole('heading', { name: '收藏柜', exact: true })).toBeVisible()
  await drawerCard.click()
  await expect(page.getByRole('heading', { name: '核心', exact: true })).toBeVisible()

  await page.getByRole('button', { name: '管理', exact: true }).click()
  const dialog = page.locator('dialog.drawer-dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('checkbox', { name: '上肢', exact: true }).check()
  await dialog.getByRole('checkbox', { name: '下肢', exact: true }).check()
  await dialog.getByRole('button', { name: '添加所选', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '移除子收藏夹 上肢' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '移除子收藏夹 下肢' })).toBeVisible()
  await dialog.getByRole('button', { name: '关闭管理抽屉' }).click()

  await expect(page.getByRole('button', { name: '打开子收藏夹 上肢' })).toBeVisible()
  await expect(page.getByRole('button', { name: '打开子收藏夹 下肢' })).toBeVisible()
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await expect(page.locator('.list-caption span').first()).toHaveAttribute('title', '独有内容')
  await expect(page.locator('.work-card')).toHaveCount(1)
  await expect(page.getByRole('button', { name: '下载此抽屉', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '洗牌播放', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '视频时长筛选：未启用', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '年份筛选', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '月份筛选', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '排序方式', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '合并展示', exact: true })).toBeVisible()
  const drawerSearch = page.getByRole('searchbox', { name: '搜索内容', exact: true })
  await drawerSearch.fill('队列作品 1')
  await expect(page.getByRole('button', { name: '打开子收藏夹 上肢' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '合并展示', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '交集', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '并集', exact: true })).toHaveCount(0)
  await expect(page.locator('.list-caption span').first()).toHaveAttribute('title', '搜索结果')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await drawerSearch.fill('')
  await expect(page.getByRole('button', { name: '打开子收藏夹 上肢' })).toBeVisible()
  await expect(page.getByRole('button', { name: '合并展示', exact: true })).toBeVisible()
  await expect(page.locator('.list-caption span').first()).toHaveAttribute('title', '独有内容')

  await page.getByRole('button', { name: '合并展示', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('3 条内容')
  await expect(page.locator('.work-card')).toHaveCount(3)
  await expect(page.getByRole('searchbox', { name: '搜索内容', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '下载此抽屉', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '洗牌播放', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '年份筛选', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '月份筛选', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '排序方式', exact: true })).toBeVisible()
  await page.getByRole('searchbox', { name: '搜索内容', exact: true }).fill('不存在的关键词xyz')
  await expect(page.getByRole('heading', { name: '没有匹配内容' })).toBeVisible()
  await expect(page.getByRole('button', { name: '返回抽屉视图', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '清空筛选', exact: true }).click()
  await expect(page.locator('.work-card')).toHaveCount(3)
  await expect(page.getByRole('button', { name: '返回抽屉视图', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '交集', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '管理', exact: true })).toHaveCount(0)

  await page.getByRole('button', { name: '返回抽屉视图', exact: true }).click()
  await expect(page.getByRole('button', { name: '打开子收藏夹 上肢' })).toBeVisible()
  await page.getByRole('button', { name: '交集', exact: true }).click()
  await expect(page.getByRole('checkbox', { name: '核心（抽屉本体）' })).toBeVisible()
  await expect(page.locator('.cabinet-section-head')).toContainText('再选择 2 个收藏夹')
  await page.getByRole('checkbox', { name: '上肢', exact: true }).check()
  await expect(page.locator('.cabinet-section-head')).toContainText('再选择 1 个收藏夹')
  await page.getByRole('checkbox', { name: '下肢', exact: true }).check()
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await expect(page.locator('.list-caption span').first()).toHaveAttribute('title', '交集内容 · 上肢 ∩ 下肢')
  await expect(page.locator('.work-card')).toHaveCount(1)
  await expect(page.getByRole('button', { name: '下载此抽屉', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '洗牌播放', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '视频时长筛选：未启用', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '年份筛选', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '月份筛选', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '排序方式', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await expect(page.locator('.batch-bar')).toContainText('已选 0 条')
  await expect(page.getByRole('button', { name: '导出所选内容', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '选择全部筛选结果', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '清空选择', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '从收藏夹中移除', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '移动到其他收藏夹', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '取消抖音收藏', exact: true })).toBeVisible()
  await page.locator('.work-select').check()
  await expect(page.locator('.batch-bar')).toContainText('已选 1 条')
  await page.getByRole('button', { name: '清空选择', exact: true }).click()
  await expect(page.locator('.batch-bar')).toHaveCount(0)

  await expect(page.getByRole('button', { name: '并集', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '并集', exact: true }).click()
  await expect(page.locator('.list-caption span').first()).toHaveAttribute('title', '并集内容 · 上肢 ∪ 下肢')
  await expect(page.getByRole('checkbox', { name: '上肢', exact: true })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: '下肢', exact: true })).toBeChecked()

  await page.getByRole('button', { name: '返回抽屉视图', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.getByRole('button', { name: '打开子收藏夹 上肢' }).click()
  await expect(page.getByRole('button', { name: '收藏', exact: true })).toHaveAttribute(
    'aria-current',
    'page'
  )
  await expect(page.getByRole('combobox', { name: '收藏夹筛选', exact: true })).toContainText('上肢 · 1')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await expect(page.getByRole('combobox', { name: '排序方式', exact: true })).toBeVisible()

  await page.getByRole('button', { name: '收藏柜', exact: true }).click()
  await expect(drawerCard).toBeVisible()
  await drawerCard.click()
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await expect(page.locator('.work-card')).toHaveCount(1)
  await expect(page.locator('.list-caption .list-actions button')).toHaveCSS('font-size', '11px')
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await expect(page.locator('.batch-bar')).toContainText('已选 0 条')
  await page.locator('.work-select').check()
  await expect(page.locator('.work-item.is-selected')).toHaveCount(1)
  await expect(page.locator('.batch-bar')).toContainText('已选 1 条')
  await page.getByRole('button', { name: '从收藏夹中移除', exact: true }).click()
  await expect(page.locator('.notice[role="status"]')).toContainText('已从“核心”移出 1 条作品')
  await expect(page.getByRole('heading', { name: '没有独属于抽屉的内容' })).toBeVisible()

  await page.getByRole('button', { name: '合并展示', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('2 条内容')
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await expect(page.locator('.batch-bar')).toContainText('已选 0 条')
  await expect(page.getByRole('button', { name: '导出所选内容', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '选择全部筛选结果', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '清空选择', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '取消抖音收藏', exact: true })).toBeVisible()
  await page.locator('.work-select').first().check()
  await expect(page.locator('.batch-bar')).toContainText('已选 1 条')
  await page.getByRole('button', { name: '从收藏夹中移除', exact: true }).click()
  await expect(page.locator('.notice[role="status"]')).toContainText(
    '已从抽屉“核心”包含的收藏夹中移出 1 条作品'
  )
  await expect(page.locator('.list-caption')).toContainText('1 条内容')

  await invoke('favoriteFolderCreateLocal', { accountId, title: '其他', private: true })
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.locator('.work-select').first().check()
  await page.getByRole('button', { name: '移动到其他收藏夹', exact: true }).click()
  const moveDialog = page.getByRole('dialog', { name: '移动到其他收藏夹', exact: true })
  await expect(moveDialog).toBeVisible()
  await expect(moveDialog.getByRole('checkbox')).toHaveCount(1)
  await moveDialog.getByRole('checkbox', { name: '加入 其他', exact: true }).check()
  await moveDialog.getByRole('button', { name: '更新 1 条作品的收藏夹', exact: true }).click()
  await expect(page.locator('.notice[role="status"]')).toContainText('已更新 1 条作品的收藏夹')
  await expect(page.locator('.list-caption')).toContainText('0 条内容')
})

test('adds the playing work to a drawer from the player favorite picker', async () => {
  test.setTimeout(testTimeout(90_000))
  const { accountId, ids } = await prepareQueue(1)
  const drawer = (await invoke('favoriteDrawerCreate', { accountId, title: '功能性训练', folderId: null }))
    .data
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.getByRole('button', { name: '收藏当前作品', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  const drawerRow = dialog.locator('.favorite-folder-row:not(.favorite-default)').first()
  await expect(drawerRow).toContainText('功能性训练')
  await expect(drawerRow).toContainText('抽屉')
  const checkbox = dialog.getByRole('checkbox', { name: '功能性训练', exact: true })
  await checkbox.check()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect((await invoke('favoriteFolderMemberships', { accountId, workIds: ids })).data).toEqual(
    expect.arrayContaining([expect.objectContaining({ folderId: drawer.id, count: 1 })])
  )
})

test('collapses the sidebar to a rail that keeps the main tabs and stays collapsed after restart', async () => {
  const width = () => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width)
  await expect.poll(width).toBeGreaterThan(200)
  await page.getByRole('button', { name: '收起侧边栏' }).click()
  await expect.poll(width).toBeLessThan(80)
  await expect.poll(width).toBeGreaterThan(50)
  await expect(page.getByRole('button', { name: '喜欢' })).toBeVisible()
  await page.getByRole('button', { name: '喜欢' }).click()
  await expect(page.getByRole('button', { name: '喜欢' })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('button', { name: '展开侧边栏' })).toBeVisible()
  await expect.poll(async () => (await invoke('snapshot')).data.appPreferences.sidebarCollapsed).toBe(true)
  await page.getByRole('button', { name: '展开侧边栏' }).click()
  await expect.poll(width).toBeGreaterThan(200)
  await page.getByRole('button', { name: '收起侧边栏' }).click()
  await expect.poll(width).toBeLessThan(80)
  await app.close()
  await launch()
  await expect.poll(width).toBeLessThan(80)
  await expect(page.getByRole('button', { name: '喜欢' })).toBeVisible()
  await page.getByRole('button', { name: '展开侧边栏' }).click()
  await expect.poll(width).toBeGreaterThan(200)
})

test('executes main-world requests in a hidden account session, saves pages and continues with the exact cursor', async ({}, info) => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  expect((await invoke('probe', { accountId })).ok).toBe(true)
  await page.getByText('诊断与运行记录', { exact: true }).click()
  expect((await invoke('collectPage', { accountId, continue: false })).ok).toBe(true)
  expect((await invoke('collectPage', { accountId, continue: true })).ok).toBe(true)
  expect((await invoke('collectPage', { accountId, continue: false })).ok).toBe(true)
  expect((await invoke('collectPage', { accountId, continue: true })).ok).toBe(true)
  const calls = await app.evaluate(() => (globalThis as any).__mylikeTestCalls as string[])
  const likes = calls.filter((value) => value.includes('/aweme/favorite/')).map((value) => new URL(value))
  expect(likes.map((url) => url.searchParams.get('max_cursor'))).toEqual([
    '0',
    '7381234567890123457',
    '0',
    '7381234567890123459'
  ])
  expect(likes.every((url) => url.searchParams.get('_fixture_sdk') === 'page-main-world')).toBe(true)
  expect(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .filter((win) => win.webContents.getURL().startsWith('https://www.douyin.com/'))
        .map((win) => win.isVisible())
    )
  ).toEqual([false])
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.getByRole('button', { name: /测试视频：喜欢的日常/ })).toBeVisible()
  await screenshot(info.outputPath('library-with-content.png'))
  await installMedia()
  await page.getByRole('button', { name: /测试视频：喜欢的日常/ }).click()
  await expect(page.getByRole('region', { name: '播放器' })).toBeVisible()
  await expect
    .poll(() => page.locator('video').evaluate((video) => (video as HTMLVideoElement).readyState))
    .toBeGreaterThanOrEqual(2)
  await screenshot(info.outputPath('player.png'))
  await page.getByRole('button', { name: '返回内容库' }).click()
  await expect(page.locator('video')).toHaveCount(0)
  expect((await invoke('query', { accountId })).data.total).toBe(1)
  await app.close()
  await launch()
  expect((await invoke('query', { accountId })).data.items[0].id).toBe(workId)
})

test('rejects hostile command parameters and calls from another renderer', async () => {
  const accountId = await addAccount()
  const result = await invoke('media', { accountId, workId: "');process.exit();//" })
  expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  const preload = join(await app.evaluate(({ app }) => app.getAppPath()), 'out/preload/index.cjs')
  const foreign = await app.evaluate(async ({ BrowserWindow }, preload) => {
    const win = new BrowserWindow({
      show: false,
      webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false }
    })
    try {
      await win.loadURL('data:text/html,<html><body>untrusted</body></html>')
      return await win.webContents.executeJavaScript("window.mylike.invoke('snapshot', {})")
    } finally {
      win.destroy()
    }
  }, preload)
  expect(foreign).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } })
})

test('automatically collects, pauses, restores its task after restart and plays during collection', async ({}, info) => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await installMedia()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeLongCollection = true
  })
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.pages).toBeGreaterThanOrEqual(1)
  await page
    .getByRole('button', { name: /测试视频：喜欢的日常/ })
    .first()
    .click()
  await expect.poll(async () => page.locator('video').count()).toBe(1)
  await expect
    .poll(() => page.locator('video').evaluate((video) => (video as HTMLVideoElement).readyState))
    .toBeGreaterThanOrEqual(2)
  await page.getByRole('button', { name: '返回内容库' }).click()
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  await page
    .getByRole('region', { name: '自动采集任务', exact: true })
    .getByRole('button', { name: '停止', exact: true })
    .click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('stopped')
  const paused = (await invoke('snapshot')).data.collection
  await screenshot(info.outputPath('collection-paused.png'))
  expect(paused.pages).toBeGreaterThanOrEqual(1)
  expect((await invoke('query', { accountId })).data.total).toBe(paused.added)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    id: paused.id,
    status: 'stopped',
    pages: paused.pages,
    cursor: paused.cursor
  })
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeEndCollection = true
  })
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  await page
    .getByRole('region', { name: '自动采集任务' })
    .getByRole('button', { name: '向下采集', exact: true })
    .click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 20000 })
    .toBe('completed')
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    pages: paused.pages + 1,
    added: paused.added,
    received: paused.received
  })
  await expect(page.getByRole('region', { name: '自动采集任务' })).toContainText('已完成')
})

test('recovers the committed collection cursor after a forced process exit and waits for explicit resume', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  const cursor = '7381234567890123457'
  await app.evaluate((_electron, cursor) => {
    ;(globalThis as any).__mylikeHoldLikesAt = cursor
  }, cursor)
  const start = await invoke('collectionStart', { accountId, mode: 'update' })
  expect(start.ok).toBe(true)
  await expect.poll(() => app.evaluate(() => !!(globalThis as any).__mylikeReleaseLikes)).toBe(true)
  expect((await invoke('snapshot')).data.collection).toMatchObject({ pages: 1, cursor, status: 'running' })
  await terminateApp(app, profile)
  await launch()
  await installPlatform(accountId)
  expect((await invoke('snapshot')).data).toMatchObject({
    busy: false,
    collection: { id: start.data.id, pages: 1, cursor, status: 'paused', errorCode: 'INTERRUPTED' },
    engine: { status: 'stopped' }
  })
  expect((await invoke('query', { accountId })).data.total).toBe(1)
  expect(await app.evaluate(() => (globalThis as any).__mylikeTestCalls.length)).toBe(0)
  expect((await invoke('collectionControl', { accountId, taskId: start.data.id, action: 'resume' })).ok).toBe(
    true
  )
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
  expect((await invoke('snapshot')).data.collection).toMatchObject({ pages: 3, received: 2, added: 1 })
  const firstCursor = await app.evaluate(() => {
    const likes = ((globalThis as any).__mylikeTestCalls as string[]).find((url) =>
      url.includes('/aweme/favorite/')
    )!
    return new URL(likes).searchParams.get('max_cursor')
  })
  expect(firstCursor).toBe(cursor)
})

test('pauses with an engine crash reason and resumes collection from its committed cursor', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  const cursor = '7381234567890123457'
  await app.evaluate((_electron, cursor) => {
    ;(globalThis as any).__mylikeHoldLikesAt = cursor
  }, cursor)
  const start = await invoke('collectionStart', { accountId, mode: 'update' })
  expect(start.ok).toBe(true)
  await expect.poll(() => app.evaluate(() => !!(globalThis as any).__mylikeReleaseLikes)).toBe(true)
  await app.evaluate(async ({ BrowserWindow, session }, accountId) => {
    const partition = session.fromPartition(`persist:mylike-${accountId}`)
    const engine = BrowserWindow.getAllWindows().find((win) => win.webContents.session === partition)!
    await new Promise<void>((resolve) => {
      engine.webContents.once('render-process-gone', () => resolve())
      engine.webContents.forcefullyCrashRenderer()
    })
  }, accountId)
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('paused')
  expect((await invoke('snapshot')).data).toMatchObject({
    busy: false,
    collection: { pages: 1, cursor, errorCode: 'BROWSER_CRASHED' },
    engine: { status: 'failed' }
  })
  expect((await invoke('query', { accountId })).data.total).toBe(1)
  await app.evaluate(({ BrowserWindow, session }, accountId) => {
    const partition = session.fromPartition(`persist:mylike-${accountId}`)
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.session === partition)!
      .close()
  }, accountId)
  expect((await invoke('snapshot')).data.engine.status).toBe('failed')
  await app.evaluate(() => {
    delete (globalThis as any).__mylikeHoldLikesAt
    ;(globalThis as any).__mylikeReleaseLikes()
  })
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  const card = page.getByRole('region', { name: '自动采集任务', exact: true })
  await expect(card).not.toContainText(/BROWSER_CRASHED|SDK|ERR_|断点|游标/)
  await expect(card.getByRole('button', { name: '打开抖音窗口', exact: true })).toHaveCount(0)
  await card.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    id: start.data.id,
    pages: 3,
    received: 2,
    added: 1,
    errorCode: null
  })
  await expect(card.locator('.task-badge')).toHaveText('已完成')
})

test('stops an in-flight request without binding identity or advancing the cursor', async () => {
  const accountId = await addAccount()
  const other = (await invoke('createAccount', { name: '另一个测试账号' })).data.id
  expect((await invoke('switchAccount', { accountId })).ok).toBe(true)
  await installPlatform(accountId, 'identity')
  const request = invoke('probe', { accountId })
  await expect.poll(async () => (await invoke('snapshot')).data.busy).toBe(true)
  await expect
    .poll(async () =>
      (await app.evaluate(() => (globalThis as any).__mylikeTestCalls as string[])).some((value) =>
        value.includes('/profile/self/')
      )
    )
    .toBe(true)
  expect(await invoke('switchAccount', { accountId: other })).toMatchObject({
    ok: false,
    error: { code: 'BUSY' }
  })
  await invoke('stopRequest')
  expect(await request).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
  const state = (await invoke('snapshot')).data
  expect(state.busy).toBe(false)
  expect(state.accounts[0].remoteId).toBeNull()
  expect((await invoke('query', { accountId })).data.total).toBe(0)
  expect((await invoke('switchAccount', { accountId: other })).ok).toBe(true)
  expect((await invoke('snapshot')).data.activeAccountId).toBe(other)
})

test('opens the login window when identity is missing and persists a rate-limit pause without retrying', async () => {
  test.setTimeout(testTimeout(120000))
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
  })
  const task = (await invoke('collectionStart', { accountId, mode: 'update' })).data
  // A cold engine may take 35s to initialize plus one bounded identity request.
  await expect
    .poll(
      async () => {
        const state = (await invoke('snapshot')).data
        return { error: state.collection?.errorCode, engine: state.engine.status }
      },
      { timeout: 50000 }
    )
    .toMatchObject({ error: 'AUTH_REQUIRED' })
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('visible')
  await expect.poll(async () => (await invoke('snapshot')).data.collectionActivity).toBeNull()
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  const card = page.getByRole('region', { name: '自动采集任务', exact: true })
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
  expect((await invoke('snapshot')).data.accessChecks).toEqual([])
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
    ;(globalThis as any).__mylikeRateLimited = true
  })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('ready')
  expect((await invoke('snapshot')).data).toMatchObject({
    collection: { id: task.id, status: 'paused', errorCode: 'AUTH_REQUIRED' },
    accessChecks: expect.arrayContaining([expect.objectContaining({ accountId, operation: 'self' })])
  })
  await expect(card.getByRole('button', { name: '向下采集', exact: true })).toBeEnabled()
  await card.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.errorCode).toBe('RATE_LIMITED')
  await expect.poll(async () => (await invoke('snapshot')).data.collectionActivity).toBeNull()
  const calls = await app.evaluate(() => (globalThis as any).__mylikeTestCalls as string[])
  expect(calls.filter((url) => url.includes('/aweme/favorite/'))).toHaveLength(1)
  expect((await invoke('query', { accountId })).data.total).toBe(0)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    id: task.id,
    status: 'paused',
    errorCode: 'RATE_LIMITED',
    pages: 0,
    cursor: '0'
  })
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
  await installPlatform(accountId)
  await invoke('collectionControl', { accountId, taskId: task.id, action: 'resume' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 20000 })
    .toBe('completed')
})

test('stops while the page is loading before issuing any identity request', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId, 'page')
  const request = invoke('probe', { accountId })
  await expect.poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleasePage)).toBe('function')
  await invoke('stopRequest')
  expect(await request).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
  expect((await invoke('snapshot')).data.busy).toBe(false)
  await app.evaluate(() => (globalThis as any).__mylikeReleasePage())
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('ready')
  expect(await app.evaluate(() => (globalThis as any).__mylikeTestCalls)).toEqual([
    'https://www.douyin.com/user/self?showTab=like'
  ])
  expect((await invoke('snapshot')).data.accounts[0].remoteId).toBeNull()
})

test('keeps gallery music while changing slides and releases media when leaving playback', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await installMedia()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeGallery = true
  })
  expect((await invoke('collectPage', { accountId, continue: false })).ok).toBe(true)
  await page.getByRole('button', { name: /测试视频：喜欢的日常/ }).click()
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).readyState))
    .toBeGreaterThanOrEqual(2)
  await expect
    .poll(() => page.locator('audio').evaluate((node) => (node as HTMLAudioElement).readyState))
    .toBeGreaterThanOrEqual(2)
  await page.evaluate(() => {
    ;(window as any).__mediaBeforeExit = [...document.querySelectorAll('video, audio')]
  })
  await page.getByRole('button', { name: '下一张', exact: true }).click()
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  await expect(page.locator('video')).toHaveCount(0)
  await expect(page.locator('audio')).toHaveAttribute(
    'src',
    'https://sf11-cdn-tos.douyinstatic.com/music.mp4'
  )
  expect(
    await page.locator('audio').evaluate((node) => (node as HTMLAudioElement).readyState)
  ).toBeGreaterThanOrEqual(2)
  await page.getByRole('button', { name: '返回内容库' }).click()
  await expect(page.locator('video, audio')).toHaveCount(0)
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__mediaBeforeExit.every(
          (node: HTMLMediaElement) => !node.isConnected && node.paused && !node.hasAttribute('src')
        )
      )
    )
    .toBe(true)
})

test('releases and recreates the engine while keeping account cookies across app restart', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(async ({ session }, accountId) => {
    await session.fromPartition(`persist:mylike-${accountId}`).cookies.set({
      url: 'https://www.douyin.com/',
      name: 'mylike_fixture_login',
      value: 'controlled-session-only',
      secure: true,
      httpOnly: true,
      expirationDate: Math.floor(Date.now() / 1000) + 3600
    })
  }, accountId)
  expect((await invoke('probe', { accountId })).ok).toBe(true)
  const engineId = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) =>
        win.webContents.getURL().startsWith('https://www.douyin.com/')
      )!.id
  )
  expect((await invoke('releaseEngine')).ok).toBe(true)
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
  expect(
    await app.evaluate(
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().filter((win) =>
          win.webContents.getURL().startsWith('https://www.douyin.com/')
        ).length
    )
  ).toBe(0)
  expect((await invoke('probe', { accountId })).ok).toBe(true)
  expect(
    await app.evaluate(
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().find((win) =>
          win.webContents.getURL().startsWith('https://www.douyin.com/')
        )!.id
    )
  ).not.toBe(engineId)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.activeAccountId).toBe(accountId)
  expect(
    await app.evaluate(async ({ session }, accountId) => {
      const cookies = await session
        .fromPartition(`persist:mylike-${accountId}`)
        .cookies.get({ name: 'mylike_fixture_login' })
      return cookies.some((cookie) => cookie.value === 'controlled-session-only')
    }, accountId)
  ).toBe(true)
  await installPlatform(accountId)
  expect((await invoke('probe', { accountId })).ok).toBe(true)
})

test('retries a page navigation during collection without treating it as a user stop', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeSlowFirstIdentity = true
  })
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect
    .poll(() =>
      app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/profile/self/'))
      )
    )
    .toBe(true)
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().startsWith('https://www.douyin.com/'))!
      .webContents.reload()
  })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 25000 })
    .toBe('completed')
  expect((await invoke('snapshot')).data.collection).toMatchObject({ pages: 3, added: 1, errorCode: null })
})

test('keeps a 50k library virtualized and deletes exactly the selected snapshot while preserving other accounts', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  const accountId = await addAccount(),
    other = (await invoke('createAccount', { name: '隔离测试账号' })).data.id
  await invoke('switchAccount', { accountId })
  await app.evaluate(
    async ({ app }, { accountId, other }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite'),
        { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;')
      try {
        const work = db.prepare(
            'INSERT INTO works(id,title,author,publishedAt,coverUrl,mediaType,isLive,authorId) VALUES(?,?,?,?,?,?,?,?)'
          ),
          member = db.prepare('INSERT INTO account_items(accountId,workId,firstSeen) VALUES(?,?,?)')
        for (let i = 0; i < 50000; i++) {
          const id = String(8000000000000000n + BigInt(i))
          work.run(
            id,
            `第 ${i} 条 · ${i % 10 === 0 ? '旅行' : '日常'}`,
            '示例作者',
            +new Date(2024, i % 12, 1) / 1000,
            null,
            i % 2 ? 'gallery' : 'video',
            0,
            null
          )
          member.run(accountId, id, i)
        }
        member.run(other, '8000000000000000', 0)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      } finally {
        db.close()
      }
    },
    { accountId, other }
  )
  const firstQueryStart = performance.now()
  expect((await invoke('query', { accountId })).data.total).toBe(50000)
  console.log('50k first worker + IPC query ms:', Math.round(performance.now() - firstQueryStart))
  await page.reload()
  await expect(page.locator('.list-caption')).toContainText('50000 条内容')
  expect(await page.locator('.work-card').count()).toBeLessThan(100)
  const durations: number[] = []
  for (let i = 0; i < 20; i++) {
    const begin = performance.now()
    expect(
      (
        await invoke('query', {
          accountId,
          search: i % 2 ? '旅行' : '',
          sort: i % 2 ? 'collected' : 'published'
        })
      ).ok
    ).toBe(true)
    durations.push(performance.now() - begin)
  }
  console.log('50k worker + IPC query p95 ms:', Math.round(durations.sort((a, b) => a - b)[18]!))
  await chooseOption('月份筛选', '2 月')
  await expect(page.locator('.list-caption')).toContainText('4167 条内容')
  await chooseOption('月份筛选', '全部月份')
  await expect(page.getByLabel('内容排序')).toHaveCount(0)
  await expect(page.locator('.list-caption')).toContainText('50000 条内容')
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '选择前 1000 条', exact: true }).click()
  await expect(page.getByText('已选 1000 条', { exact: true })).toBeVisible()
  const selected = (await invoke('matchingIds', { accountId })).data as string[]
  expect(selected).toHaveLength(1000)
  await expect(page.getByRole('button', { name: '取消抖音点赞', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: '取消抖音点赞', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: '取消抖音点赞', exact: true })
  await expect(confirmation).toContainText('取消 1000 条作品')
  await confirmation.getByRole('button', { name: '取消', exact: true }).click()
  await installPlatform(accountId)
  expect((await invoke('collectPage', { accountId, continue: false })).ok).toBe(true)
  await expect(page.getByText('内容有更新，清空选择后刷新。')).toBeVisible()
  await expect(page.getByText('已选 1000 条', { exact: true })).toBeVisible()
  await expect(page.locator('.list-caption')).toContainText('50000 条内容')
  const frozenHeight = await page
    .locator('.virtual-grid')
    .evaluate((node) => node.getBoundingClientRect().height)
  await scrollLibraryToEnd()
  await expect(page.locator('.library-load-status')).toContainText('清空选择后继续加载')
  await page.waitForTimeout(250)
  expect(await page.locator('.virtual-grid').evaluate((node) => node.getBoundingClientRect().height)).toBe(
    frozenHeight
  )
  await screenshot(info.outputPath('library-selection-50k.png'))
  await installMedia()
  await page.getByRole('button', { name: '播放所选', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.playback?.total).toBe(1000)
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  await expect(page.getByRole('button', { name: '播放队列第 1 条', exact: true })).toBeVisible()
  expect(await page.locator('.queue-row').count()).toBeLessThan(100)
  const tail = (
    await invoke('queueItems', {
      accountId,
      queueId: (await invoke('snapshot')).data.playback.queueId,
      offset: 950,
      limit: 50
    })
  ).data
  expect(tail.items).toHaveLength(50)
  expect(tail.items.some((item: any) => item.work.id === workId)).toBe(false)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.getByText('已选 1000 条', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '删除本地条目', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '删除本地条目' })).toContainText('1000 条记录')
  await screenshot(info.outputPath('local-delete-confirm.png'))
  await page.getByRole('button', { name: '确认删除本地条目', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.list-caption')).toContainText('49001 条内容')
  expect((await invoke('query', { accountId: other })).data.total).toBe(1)
  const remaining = await app.evaluate(
    ({ app }, { accountId, selected, workId }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
      const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      try {
        return {
          selected: Number(
            db
              .prepare(
                'SELECT count(*) AS n FROM account_items WHERE accountId=? AND workId IN (SELECT value FROM json_each(?))'
              )
              .get(accountId, JSON.stringify(selected))!.n
          ),
          newItem: !!db
            .prepare('SELECT 1 FROM account_items WHERE accountId=? AND workId=?')
            .get(accountId, workId)
        }
      } finally {
        db.close()
      }
    },
    { accountId, selected, workId }
  )
  expect(remaining).toEqual({ selected: 0, newItem: true })
})

test('persists playback position and preferences across restart and suppresses resume after natural completion', async () => {
  test.setTimeout(testTimeout(60000))
  const { accountId } = await prepareQueue(1)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByLabel('自动连播').uncheck()
  await chooseOption('播放 / 暂停快捷键', 'K')
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.shortcuts.playPause)
    .toBe('KeyK')
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.keyboard.press('k')
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused))
    .toBe(true)
  await page.getByLabel('音量').focus()
  await page.keyboard.press('ArrowRight')
  await page.getByRole('button', { name: '倍速', exact: true }).click()
  await page.getByRole('menuitemradio', { name: '1.5x', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.volume).toBeCloseTo(0.75)
  await seekVideo(2.25)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeCloseTo(2.25, 1)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.getByRole('button', { name: '继续回看', exact: true })).toBeVisible()
  const saved = (await invoke('snapshot')).data.playback
  expect(saved.position.seconds).toBeCloseTo(2.25, 1)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data).toMatchObject({
    activeAccountId: accountId,
    playback: { queueId: saved.queueId, index: 0, completed: false },
    playbackPreferences: { volume: 0.75, speed: 1.5 }
  })
  expect((await invoke('snapshot')).data.playback.position.seconds).toBeCloseTo(2.25, 1)
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
  await installPlatform(accountId)
  await installMedia()
  await page.getByRole('button', { name: '继续回看', exact: true }).click()
  await readyVideo()
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeGreaterThan(2)
  // Pause through the configured shortcut before the short fixture can finish
  // while navigation is animating; pause-button interaction is covered separately.
  await page.keyboard.press('k')
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused))
    .toBe(true)
  await seekVideo(2.75)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).seeking))
    .toBe(false)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.playback.position.seconds).toBeCloseTo(2.75, 1)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: true } })
  await installPlatform(accountId)
  await installMedia()
  // A hidden Windows window may not report animation frames, so Playwright's
  // actionability wait can outlive this test's budget. Click synchronously; the
  // button itself is already attached and enabled.
  await page
    .getByRole('button', { name: '继续回看', exact: true })
    .evaluate((node) => (node as HTMLButtonElement).click())
  await readyVideo()
  await seekVideo({ fromEnd: 0.1 }, true)
  await expect.poll(async () => (await invoke('snapshot')).data.playback.completed).toBe(true)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.getByRole('button', { name: '继续回看', exact: true })).toHaveCount(0)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.playback.completed).toBe(true)
  await expect(page.getByRole('button', { name: '继续回看', exact: true })).toHaveCount(0)
})

test('promotes the pending next-item prefetch without cancelling or repeating its detail request', async () => {
  const { ids } = await prepareQueue(3)
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__mylikeHoldDetailOnce = id
  }, ids[1]!)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  const count = () =>
    app.evaluate(
      (_electron, id) =>
        ((globalThis as any).__mylikeTestCalls as string[]).filter(
          (url) => url.includes('/aweme/detail/') && new URL(url).searchParams.get('aweme_id') === id
        ).length,
      ids[1]!
    )
  await expect.poll(count).toBe(1)
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await expect(page.locator('.player-queue-position')).toHaveText('2 / 3')
  await app.evaluate(() => {
    ;(globalThis as any).__releaseHeldDetail?.()
  })
  await readyVideo(1)
  expect(await count()).toBe(1)
  await expect(page.getByRole('region', { name: '播放器' })).not.toContainText('暂时无法播放')
})

test('promotes a queued next-item read when advancing while a different media read owns the lane', async () => {
  const { accountId, ids } = await prepareQueue(3)
  const queue = (await invoke('queueCreate', { accountId, source: { type: 'ids', ids }, mode: 'sequence' }))
    .data
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__mylikeHoldDetailOnce = id
  }, queue.work.id)
  const first = invoke('media', {
    accountId,
    workId: queue.work.id,
    playback: { queueId: queue.queueId, revision: queue.revision }
  })
  await expect.poll(() => app.evaluate(() => typeof (globalThis as any).__releaseHeldDetail)).toBe('function')
  const pending = invoke('media', {
    accountId,
    workId: queue.next.id,
    playback: { queueId: queue.queueId, revision: queue.revision }
  })
  await invoke('queueMove', { accountId, queueId: queue.queueId, target: 'next' })
  await app.evaluate(() => {
    ;(globalThis as any).__releaseHeldDetail?.()
  })
  expect((await first).error.code).toBe('CANCELLED')
  expect((await pending).data.work.id).toBe(queue.next.id)
  expect((await invoke('snapshot')).data.playback.work.id).toBe(queue.next.id)
})

test('reuses the decoded next video without a second CDN request and releases detached warmups on exit', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  const { ids } = await prepareQueue(3)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false } })
  await app.evaluate(() => {
    ;(globalThis as any).__mediaResponseDelayMs = 900
  })
  await page.evaluate(() => {
    const create = document.createElement.bind(document)
    ;(window as any).__createdVideos = []
    ;(document as any).createElement = (tag: string, ...args: unknown[]) => {
      const node = (create as any)(tag, ...args)
      if (tag === 'video') (window as any).__createdVideos.push(node)
      return node
    }
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo(0)
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  const source = `https://fixture.douyinvod.com/video-${ids[1]}.mp4`
  await expect
    .poll(() =>
      page.evaluate((source) => {
        const node = (window as any).__createdVideos.find((v: HTMLVideoElement) => v.src === source)
        if (node?.readyState >= 2) (window as any).__preparedNext = node
        return (
          !!node &&
          !node.isConnected &&
          node.paused &&
          node.muted &&
          node.volume === 0 &&
          node.readyState >= 2
        )
      }, source)
    )
    .toBe(true)
  const count = () =>
    app.evaluate(
      (_electron, source) =>
        ((globalThis as any).__mediaRequests as string[]).filter((url) => url === source).length,
      source
    )
  const before = await count()
  // Measure an actual visible compositor, not Chromium's hidden-window frame throttle.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
      .showInactive()
  })
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  )
  await page.evaluate(() => {
    const node = (window as any).__preparedNext as HTMLVideoElement
    const at = performance.now()
    const observer = new MutationObserver(() => {
      if (!node.isConnected) return
      ;(window as any).__nextFrame = { ready: node.readyState, mountedMs: performance.now() - at }
      node.requestVideoFrameCallback(() => {
        ;(window as any).__nextFrame.paintedMs = performance.now() - at
      })
      observer.disconnect()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    document.querySelector<HTMLButtonElement>('[aria-label="下一条"]')!.click()
  })
  await readyVideo(1)
  await expect.poll(() => page.evaluate(() => (window as any).__nextFrame?.paintedMs ?? 0)).toBeGreaterThan(0)
  const frame = await page.evaluate(() => (window as any).__nextFrame)
  console.log('Prepared next frame:', JSON.stringify(frame))
  expect(frame.ready).toBeGreaterThanOrEqual(2)
  expect(frame.mountedMs).toBeLessThan(process.env.CI ? 750 : 300)
  expect(frame.paintedMs).toBeLessThan(process.env.CI ? 1000 : 400)
  expect(await count()).toBe(before)
  expect(await page.evaluate(() => document.querySelector('video') === (window as any).__preparedNext)).toBe(
    true
  )
  expect(
    await page
      .locator('video')
      .evaluate((v) => ({ muted: (v as HTMLVideoElement).muted, volume: (v as HTMLVideoElement).volume }))
  ).toEqual({ muted: false, volume: preferences.volume })
  await screenshot(info.outputPath('prepared-next.png'))
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  // Leaving playback hides the accessible region before IPC flush and unmount.
  // Wait for disposal itself, rather than treating aria-hidden as completion.
  await expect(page.locator('.player-view')).toHaveCount(0)
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__createdVideos.every(
          (v: HTMLVideoElement) => !v.isConnected && v.paused && !v.getAttribute('src')
        )
      )
    )
    .toBe(true)
})

test('keeps clean screen across tracks and restores the queue, layout and fullscreen without resizing controls', async ({}, info) => {
  await prepareQueue(3)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: { ...preferences, continuous: false, shortcuts: { ...preferences.shortcuts, clean: 'KeyB' } }
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo(0)
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  const rotate = page.getByRole('button', { name: '顺时针旋转画面90度', exact: true })
  expect(
    await page.locator('.player-tools').evaluate((node) =>
      Array.from(node.children)
        .map((child) =>
          [
            'continuous-control',
            'clean-control',
            'rotate-control',
            'unlike-control',
            'favorite-control'
          ].find((className) => child.classList.contains(className))
        )
        .filter(Boolean)
    )
  ).toEqual(['continuous-control', 'clean-control', 'rotate-control', 'unlike-control', 'favorite-control'])
  await rotate.click()
  await expect(page.locator('.stage')).toHaveAttribute('data-rotation', '90')
  await expect
    .poll(() => page.locator('.stage video').evaluate((node) => getComputedStyle(node).transform))
    .toMatch(/matrix\(0, 1, -1, 0/)
  const rotatedVideo = await page.locator('.stage video').evaluate((node) => {
    const video = node as HTMLVideoElement
    const stage = video.closest('.stage')!
    return {
      width: parseFloat(getComputedStyle(video).width),
      height: parseFloat(getComputedStyle(video).height),
      stageWidth: stage.clientWidth,
      stageHeight: stage.clientHeight
    }
  })
  expect(Math.round(rotatedVideo.width)).toBe(rotatedVideo.stageHeight)
  expect(Math.round(rotatedVideo.height)).toBe(rotatedVideo.stageWidth)
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  const original = await page.locator('.player-footer').evaluate((node) => {
    const controls = document.querySelector('.playback-controls')!.getBoundingClientRect()
    const box = node.getBoundingClientRect()
    return {
      height: box.height,
      clearance: box.bottom - controls.bottom,
      buttonHeight: document.querySelector('[aria-label="下一条"]')!.getBoundingClientRect().height
    }
  })
  expect(Math.round(original.clearance)).toBeGreaterThanOrEqual(8)
  expect(Math.round(original.buttonHeight)).toBe(26)
  await page.getByRole('checkbox', { name: '清屏', exact: true }).check()
  for (const selector of ['.player-footer', '.player-heading', '.media-caption', '.queue-panel'])
    await expect(page.locator(selector)).toBeHidden()
  await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(0)
  await page.keyboard.press('ArrowDown')
  await readyVideo(1)
  await expect(page.locator('.stage')).toHaveAttribute('data-rotation', '0')
  await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(0)
  await expect(page.locator('.player-footer')).toBeHidden()
  await screenshot(info.outputPath('clean-screen.png'))
  await page.keyboard.press('Escape')
  await expect(page.getByRole('complementary', { name: '播放队列' })).toBeVisible()
  expect(await page.locator('.player-footer').evaluate((node) => node.getBoundingClientRect().height)).toBe(
    original.height
  )
  await page.keyboard.press('f')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  await page.keyboard.press('b')
  await expect(page.locator('.player-footer')).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(page.locator('.player-footer')).toBeVisible()
  expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
  await page.keyboard.press('b')
  await page.keyboard.press('b')
  await expect(page.locator('.player-footer')).toBeVisible()
})

test('mixes live original audio with gallery music and controls both through pause, mute and speed', async () => {
  await prepareQueue(2, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false } })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo(0)
  // Pin the live slide: the fixture clip is short, and an auto-advance would
  // unmount the <video> mid-test and leave only the gallery music.
  await page.locator('.gallery-progress').click({ position: { x: 2, y: 4 } })
  const sound = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('video,audio')).map((v) => ({
        volume: (v as HTMLMediaElement).volume,
        muted: (v as HTMLMediaElement).muted,
        paused: (v as HTMLMediaElement).paused,
        rate: (v as HTMLMediaElement).playbackRate
      }))
    )
  await expect.poll(sound).toEqual([
    { volume: preferences.volume, muted: false, paused: false, rate: 1 },
    { volume: preferences.musicVolume * preferences.volume, muted: false, paused: false, rate: 1 }
  ])
  await page.keyboard.press('n')
  await expect.poll(async () => (await sound()).map((v) => v.volume)).toEqual([0, 0])
  await page.keyboard.press('n')
  await page.getByRole('button', { name: '倍速', exact: true }).click()
  await page.getByRole('menuitemradio', { name: '1.5x', exact: true }).click()
  await expect.poll(async () => (await sound()).map((v) => v.rate)).toEqual([1.5, 1.5])
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await expect.poll(async () => (await sound()).map((v) => v.paused)).toEqual([true, true])
  await page.getByRole('button', { name: '开始播放', exact: true }).click()
  await expect.poll(async () => (await sound()).map((v) => v.paused)).toEqual([false, false])
  // 实况图集：悬浮左侧背景音乐图标展开音量条，只调背景音乐（musicVolume），实况原声不变。
  const musicVolumeButton = page.locator('.gallery-music-volume button')
  await musicVolumeButton.hover()
  await page.getByRole('slider', { name: '背景音乐音量', exact: true }).focus()
  await page.keyboard.press('ArrowLeft')
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.musicVolume)
    .toBeLessThan(preferences.musicVolume)
  const loweredMusic = (await invoke('snapshot')).data.playbackPreferences.musicVolume
  await expect
    .poll(async () => (await sound()).map((v) => v.volume))
    .toEqual([preferences.volume, loweredMusic * preferences.volume])
  // 单击左侧音量图标只静音/恢复背景音乐，实况原声（总音量）不受影响。
  await musicVolumeButton.click()
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.musicVolume).toBe(0)
  await expect.poll(async () => (await sound()).map((v) => v.volume)).toEqual([preferences.volume, 0])
  await expect(page.getByRole('button', { name: '恢复背景音乐音量', exact: true })).toBeVisible()
  await musicVolumeButton.click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.musicVolume)
    .toBe(loweredMusic)
  await expect
    .poll(async () => (await sound()).map((v) => v.volume))
    .toEqual([preferences.volume, loweredMusic * preferences.volume])
  // 右侧总音量（volume）同时缩放实况原声与背景音乐。
  await page.getByRole('slider', { name: '音量', exact: true }).focus()
  await page.keyboard.press('ArrowLeft')
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.volume)
    .toBeLessThan(preferences.volume)
  const loweredMaster = (await invoke('snapshot')).data.playbackPreferences.volume
  await expect
    .poll(async () => (await sound()).map((v) => v.volume))
    .toEqual([loweredMaster, loweredMusic * loweredMaster])
})

test('shares one volume value between both gallery volume controls when the gallery has no live photo', async () => {
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeGalleryNoLive = true
  })
  await prepareQueue(1, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await expect(page.locator('audio')).toHaveCount(1)
  // 纯图集只有背景音乐：左侧背景音乐音量与右侧音量共用同一个数值，改一处另一处跟着变。
  const musicVolume = () => page.locator('audio').evaluate((node) => (node as HTMLAudioElement).volume)
  const sliderValue = async (name: string) =>
    Number(await page.getByRole('slider', { name, exact: true }).inputValue())
  await expect.poll(musicVolume).toBe(preferences.volume)
  const musicVolumeButton = page.locator('.gallery-music-volume button')
  await musicVolumeButton.hover()
  await expect.poll(() => sliderValue('背景音乐音量')).toBe(preferences.volume)
  await expect.poll(() => sliderValue('音量')).toBe(preferences.volume)
  await page.getByRole('slider', { name: '背景音乐音量', exact: true }).focus()
  await page.keyboard.press('ArrowLeft')
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.volume)
    .toBeLessThan(preferences.volume)
  const lowered = (await invoke('snapshot')).data.playbackPreferences.volume
  await expect.poll(musicVolume).toBe(lowered)
  await expect.poll(() => sliderValue('音量')).toBe(lowered)
  await page.getByRole('slider', { name: '音量', exact: true }).focus()
  await page.keyboard.press('ArrowLeft')
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.volume)
    .toBeLessThan(lowered)
  const loweredAgain = (await invoke('snapshot')).data.playbackPreferences.volume
  await expect.poll(musicVolume).toBe(loweredAgain)
  await expect.poll(() => sliderValue('背景音乐音量')).toBe(loweredAgain)
  // 共用的数值：单击左侧图标切换静音并恢复到之前的音量。
  await musicVolumeButton.click()
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.volume).toBe(0)
  await expect.poll(musicVolume).toBe(0)
  await musicVolumeButton.click()
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.volume).toBe(loweredAgain)
  await expect.poll(musicVolume).toBe(loweredAgain)
})

test('single-clicking a regular video toggles playback and double-clicking enters fullscreen', async () => {
  await prepareQueue(1)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo(0)
  const video = page.locator('video')
  await video.click()
  await expect(page.getByRole('button', { name: '继续播放媒体', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '继续播放媒体', exact: true }).click()
  await expect(page.getByRole('button', { name: '暂停播放', exact: true })).toBeVisible()
  await expect.poll(() => video.evaluate((node) => !(node as HTMLVideoElement).paused)).toBe(true)
  await video.dblclick()
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
})

test('keeps the gallery volume popup aligned with its button as side panels open', async () => {
  await prepareQueue(2, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: { ...preferences, queuePanelSide: 'left' }
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo(0)

  const volumeButton = page.locator('.gallery-music-volume button')
  const slider = page.getByRole('slider', { name: '背景音乐音量', exact: true })
  const expectPopupAligned = async () => {
    await volumeButton.hover()
    await expect(slider).toBeVisible()
    const [buttonBox, sliderBox] = await Promise.all([volumeButton.boundingBox(), slider.boundingBox()])
    expect(buttonBox).toBeTruthy()
    expect(sliderBox).toBeTruthy()
    expect(
      Math.abs(buttonBox!.x + buttonBox!.width / 2 - (sliderBox!.x + sliderBox!.width / 2))
    ).toBeLessThan(1)
  }

  await expectPopupAligned()
  const comments = page.getByRole('complementary', { name: '作品评论', exact: true })
  await page.getByRole('button', { name: '查看评论', exact: true }).click()
  await expect(comments).toBeVisible()
  await expectPopupAligned()

  const queue = page.getByRole('complementary', { name: '播放队列', exact: true })
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  await expect(queue).toBeVisible()
  await expect(page.locator('.queue-panel')).toHaveAttribute('data-side', 'left')
  await expectPopupAligned()

  await page.getByRole('button', { name: '查看评论', exact: true }).click()
  await expect(comments).toBeHidden()
  await expectPopupAligned()
})

test('keeps the latest track during rapid moves and shows comments without interrupting playback', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  const { accountId, ids } = await prepareQueue(5)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false } })
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__mylikeDelayDetail = id
  }, ids[3]!)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(2)
  await readyVideo(2)
  await expect(page.locator('video')).toHaveAttribute(
    'src',
    `https://fixture.douyinvod.com/video-${ids[2]}.mp4`
  )
  await page.evaluate(() => {
    ;(window as any).__oldQueueMedia = [...document.querySelectorAll('video,audio')]
  })
  await app.evaluate(() => {
    ;(globalThis as any).__commentRequests = []
  })
  await page.getByRole('button', { name: '查看评论', exact: true }).click()
  const comments = page.getByRole('complementary', { name: '作品评论', exact: true })
  await expect(comments).toContainText('这是测试评论')
  const image = comments.getByRole('button', { name: '放大评论图片', exact: true })
  await image.click()
  const imagePreview = page.getByRole('dialog', { name: '评论图片预览', exact: true })
  await expect(imagePreview).toBeVisible()
  await expect(imagePreview.getByRole('img', { name: '放大的评论图片' })).toHaveAttribute(
    'src',
    'https://fixture.douyinpic.com/1.svg'
  )
  await page.keyboard.press('Escape')
  await expect(imagePreview).toHaveCount(0)
  await expect(image).toBeFocused()
  await expect
    .poll(() => page.locator('.stage video').evaluate((node) => (node as HTMLVideoElement).paused))
    .toBe(false)
  await page.getByRole('button', { name: '查看回复 · 1', exact: true }).click()
  await expect(comments).toContainText('测试回复')
  const commentRequests = await app.evaluate(() => (globalThis as any).__commentRequests)
  expect(commentRequests).toEqual([
    {
      path: '/aweme/v1/web/comment/list/',
      cursor: '0',
      awemeId: ids[2],
      referrer: `https://www.douyin.com/video/${ids[2]}`,
      msToken: null,
      sdk: 'page-main-world'
    },
    {
      path: '/aweme/v1/web/comment/list/reply/',
      cursor: '0',
      commentId: '9001',
      referrer: `https://www.douyin.com/video/${ids[2]}`,
      msToken: null,
      sdk: 'page-main-world'
    }
  ])
  await page.getByRole('button', { name: '关闭评论', exact: true }).click()
  await expect(comments).toBeHidden()
  const queue = (await invoke('snapshot')).data.playback
  expect(
    (
      await invoke('comments', {
        accountId,
        workId: ids[2],
        queueId: '00000000-0000-4000-8000-000000000000',
        revision: 0
      })
    ).error.code
  ).toBe('QUEUE_CHANGED')
  expect(
    (
      await invoke('comments', {
        accountId,
        workId: 'file:///tmp/test',
        queueId: queue.queueId,
        revision: queue.revision
      })
    ).error.code
  ).toBe('INVALID_INPUT')
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await readyVideo(3)
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await expect(page.locator('video')).toHaveAttribute(
    'src',
    `https://fixture.douyinvod.com/video-${ids[1]}.mp4`
  )
  expect(await page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused)).toBe(true)
  expect(
    await page.evaluate(() =>
      (window as any).__oldQueueMedia.every(
        (node: HTMLMediaElement) => node.paused && !node.getAttribute('src')
      )
    )
  ).toBe(true)
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  await expect(page.getByRole('complementary', { name: '播放队列', exact: true })).toBeVisible()
  await screenshot(info.outputPath('playback-queue.png'))
  const mainId = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!.id
  )
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), mainId)
  try {
    await page.getByRole('button', { name: '全屏', exact: true }).click()
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
    await expect(page.getByRole('region', { name: '播放器', exact: true })).toBeVisible()
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.hide(), mainId)
  }
})

test('keeps the comments panel and favorite folder bar across works when enabled', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(5)
  await invoke('favoriteFolderCreateLocal', { accountId, title: '常驻收藏夹', private: false })
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: {
      ...preferences,
      keepCommentsPanel: true,
      keepFavoritePanel: true,
      queuePanelSide: 'left'
    }
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo(0)
  await pauseAtStart()
  const favorite = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  // The persisted bar opens with the player.
  await expect(favorite).toBeVisible()
  // It is non-modal: the video is not dimmed and the seek bar stays clickable.
  expect(await favorite.evaluate((node) => node.matches(':modal'))).toBe(false)
  await page.getByRole('slider', { name: '视频进度', exact: true }).click()
  await expect(favorite).toBeVisible()
  // The non-modal bar leaves the player controls usable.
  await page.getByRole('button', { name: '开始播放', exact: true }).click()
  await expect(page.getByRole('button', { name: '暂停播放', exact: true })).toBeVisible()
  await expect(favorite).toBeVisible()
  await pauseAtStart()
  // Wheel over the queue list does not switch works.
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  const queuePanel = page.getByRole('complementary', { name: '播放队列', exact: true })
  await expect(queuePanel).toBeVisible()
  const queueBox = await queuePanel.boundingBox()
  expect(queueBox).toBeTruthy()
  const captionBox = await page.locator('.media-caption .caption-author').boundingBox()
  expect(captionBox).toBeTruthy()
  expect(captionBox!.x).toBeGreaterThan(queueBox!.x + queueBox!.width)
  // Comments and the playback list stay open together.
  const comments = page.getByRole('complementary', { name: '作品评论', exact: true })
  await page.getByRole('button', { name: '查看评论', exact: true }).click()
  await expect(comments).toBeVisible()
  // The favorite bar makes room for the comments column instead of covering it.
  await expect
    .poll(async () => {
      const bar = await favorite.boundingBox()
      const panel = await comments.boundingBox()
      return bar && panel ? bar.x + bar.width <= panel.x : false
    })
    .toBe(true)
  await expect(queuePanel).toBeVisible()
  await page.getByRole('button', { name: '关闭评论', exact: true }).click()
  await expect(comments).toBeHidden()
  await expect(queuePanel).toBeVisible()
  await page.mouse.move(queueBox!.x + 60, queueBox!.y + 120)
  await page.mouse.wheel(0, 240)
  await page.waitForTimeout(800)
  expect((await invoke('snapshot')).data.playback.index).toBe(0)
  await page.getByRole('button', { name: '收起播放队列', exact: true }).click()
  await expect(queuePanel).toBeHidden()
  // Clicking × closes the bar; the closed state carries over to the next work.
  await page.getByRole('button', { name: '关闭收藏夹选择', exact: true }).click()
  await expect(favorite).toHaveCount(0)
  // Opening the bar again keeps the queue list open.
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  await expect(queuePanel).toBeVisible()
  await page.getByRole('button', { name: '收藏当前作品', exact: true }).click()
  await expect(favorite).toBeVisible()
  await expect(queuePanel).toBeVisible()
  await page.getByRole('button', { name: '关闭收藏夹选择', exact: true }).click()
  await page.getByRole('button', { name: '收起播放队列', exact: true }).click()
  await page.getByRole('button', { name: '查看评论', exact: true }).click()
  await expect(comments).toBeVisible()
  await seekVideo({ fromEnd: 0.1 }, true)
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index, { timeout: 20000 }).toBe(1)
  await readyVideo(1)
  await pauseAtStart()
  await expect(comments).toBeVisible()
  await expect(favorite).toHaveCount(0)
  // An open bar carries over too, stays open after saving and keeps switching
  // works on wheel input from the video area.
  await page.getByRole('button', { name: '收藏当前作品', exact: true }).click()
  await expect(favorite).toBeVisible()
  const folderBox = favorite.getByRole('checkbox', { name: '常驻收藏夹', exact: true })
  await folderBox.check()
  // Clicking a row focuses its checkbox; playback shortcuts must still reach the
  // player while the bar is open.
  await page.keyboard.press('ArrowRight')
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0)
  await pauseAtStart()
  await favorite.getByRole('button', { name: '保存', exact: true }).click()
  await expect(favorite).toBeVisible()
  await expect(folderBox).toBeChecked()
  // Unchecking the default list hands off to the uncollect confirm without
  // closing the persisted bar.
  const defaultRow = favorite.getByRole('checkbox', { name: '默认收藏列表', exact: true })
  await expect(defaultRow).toBeChecked()
  await defaultRow.uncheck()
  await favorite.getByRole('button', { name: '保存', exact: true }).click()
  const uncollectConfirm = page.getByRole('dialog', { name: '取消抖音收藏', exact: true })
  await expect(uncollectConfirm).toContainText('所有收藏夹')
  await expect(favorite).toBeVisible()
  await uncollectConfirm.getByRole('button', { name: '取消', exact: true }).click()
  await expect(uncollectConfirm).toHaveCount(0)
  await expect(favorite).toBeVisible()
  await defaultRow.check()
  // Search and create state must not leak into the next work's bar.
  await favorite.getByRole('button', { name: '搜索收藏夹', exact: true }).click()
  await favorite.getByRole('searchbox', { name: '搜索收藏夹名称', exact: true }).fill('常驻')
  await favorite.getByRole('button', { name: '新建', exact: true }).click()
  await favorite.getByRole('textbox', { name: '收藏夹名称', exact: true }).fill('临时')
  await page.mouse.move(200, 300)
  await page.mouse.wheel(0, 240)
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index, { timeout: 20000 }).toBe(2)
  await readyVideo(2)
  await pauseAtStart()
  await expect(favorite).toBeVisible()
  await expect(favorite.getByRole('searchbox', { name: '搜索收藏夹名称', exact: true })).toHaveCount(0)
  await expect(favorite.getByRole('textbox', { name: '收藏夹名称', exact: true })).toHaveCount(0)
  await expect(comments).toBeVisible()
  // With both settings off the reopened bar is modal again: it blocks wheel
  // switching until it is dismissed, and the next work closes the panels.
  await invoke('playbackPreferences', {
    preferences: { ...preferences, keepCommentsPanel: false, keepFavoritePanel: false }
  })
  await page.mouse.move(200, 300)
  await page.mouse.wheel(0, 240)
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index, { timeout: 20000 }).toBe(3)
  await readyVideo(3)
  await pauseAtStart()
  await expect(favorite).toHaveCount(0)
  await expect(comments).toBeHidden()
  await page.getByRole('button', { name: '查看评论', exact: true }).click()
  await page.getByRole('button', { name: '收藏当前作品', exact: true }).click()
  await expect(favorite).toBeVisible()
  await page.mouse.move(200, 300)
  await page.mouse.wheel(0, 240)
  await page.waitForTimeout(800)
  expect((await invoke('snapshot')).data.playback.index).toBe(3)
  await page.mouse.click(80, 90)
  await expect(favorite).toHaveCount(0)
  await page.mouse.move(200, 300)
  await page.mouse.wheel(0, 240)
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index, { timeout: 20000 }).toBe(4)
  await readyVideo(4)
  await expect(favorite).toHaveCount(0)
  await expect(comments).toBeHidden()
  // The two playback settings are the UI entry point for this behavior.
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('checkbox', { name: '刷视频时保持评论区', exact: true }).check()
  await page.getByRole('checkbox', { name: '刷视频时保持收藏夹栏', exact: true }).check()
  await expect
    .poll(async () => {
      const stored = (await invoke('snapshot')).data.playbackPreferences
      return [stored.keepCommentsPanel, stored.keepFavoritePanel]
    })
    .toEqual([true, true])
})

test('keeps the favorite folder bar above a right-side queue with cloud status icons', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(5)
  await invoke('favoriteFolderCreateLocal', {
    accountId,
    title: '这是一个名字很长的常驻收藏夹测试标题',
    private: false
  })
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: { ...preferences, keepFavoritePanel: true, queuePanelSide: 'right' }
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo(0)
  await pauseAtStart()
  const favorite = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await expect(favorite).toBeVisible()
  const row = favorite
    .locator('.favorite-folder-row')
    .filter({ hasText: '这是一个名字很长的常驻收藏夹测试标题' })
  // Local-only folders show the crossed cloud icon; folder rows show no counts.
  await expect(row.locator('svg[aria-label="仅本机收藏夹"]')).toBeVisible()
  await expect(favorite.locator('.favorite-folder-name small')).toHaveCount(0)
  // The queue width is the minimum; a longer folder title widens the bar.
  const barBox = await favorite.boundingBox()
  expect(barBox).toBeTruthy()
  expect(barBox!.width).toBeGreaterThan(320)
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  const queuePanel = page.getByRole('complementary', { name: '播放队列', exact: true })
  await expect(queuePanel).toBeVisible()
  // The bar sits below a right-side queue instead of covering it.
  await expect
    .poll(async () => {
      const bar = await favorite.boundingBox()
      const queue = await queuePanel.boundingBox()
      return bar && queue ? bar.y >= queue.y + queue.height + 6 : false
    })
    .toBe(true)
  // The bar bottom sits just above the progress bar.
  const bar = (await favorite.boundingBox())!
  const footer = (await page.locator('.player-footer').boundingBox())!
  expect(footer.y - (bar.y + bar.height)).toBeGreaterThanOrEqual(0)
  expect(footer.y - (bar.y + bar.height)).toBeLessThanOrEqual(16)
  await screenshot(info.outputPath('favorite-bar-with-queue.png'))
  // Comments still force the bar left of the panel.
  await page.getByRole('button', { name: '查看评论', exact: true }).click()
  const comments = page.getByRole('complementary', { name: '作品评论', exact: true })
  await expect(comments).toBeVisible()
  await expect
    .poll(async () => {
      const value = await favorite.boundingBox()
      const panel = await comments.boundingBox()
      return value && panel ? value.x + value.width <= panel.x : false
    })
    .toBe(true)
})

test('resumes a gallery slide and music position, then automatically advances without restarting music between slides', async () => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(2, true)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.evaluate(() => {
    ;(window as any).__galleryMusic = document.querySelector('audio')
  })
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  expect(await page.evaluate(() => (window as any).__galleryMusic === document.querySelector('audio'))).toBe(
    true
  )
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  const saved = (await invoke('snapshot')).data.playback
  expect(saved.position.slide).toBe(1)
  expect(saved.position.musicSeconds).toBeGreaterThan(0)
  await page.getByRole('button', { name: '继续回看', exact: true }).click()
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  await expect
    .poll(() => page.locator('audio').evaluate((node) => (node as HTMLAudioElement).currentTime))
    .toBeGreaterThanOrEqual(Math.max(0, saved.position.musicSeconds - 0.2))
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index, { timeout: 20000 }).toBe(1)
  await readyVideo(1)
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
})

test('loops the current video and keeps the queue open across next, jump, wheel and automatic advance', async () => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(6)
  await delayPlaybackTransitions()
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo(0)
  await page.getByRole('checkbox', { name: '连播', exact: true }).uncheck()
  const before = (await invoke('snapshot')).data.playback
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  const panel = page.getByRole('complementary', { name: '播放队列', exact: true })
  await page.locator('video').evaluate((node) => {
    ;(window as any).__loopVideo = node
  })
  await seekVideo({ fromEnd: 0.15 }, true)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeLessThan(1.5)
  expect((await invoke('snapshot')).data.playback).toMatchObject({
    queueId: before.queueId,
    revision: before.revision,
    index: 0,
    completed: false
  })
  expect(await page.evaluate(() => document.querySelector('video') === (window as any).__loopVideo)).toBe(
    true
  )
  await expect(panel).toBeVisible()
  await changeVideo(() => page.getByRole('button', { name: '下一条', exact: true }).click(), 1)
  await expect(panel).toBeVisible()
  await changeVideo(() => panel.getByRole('button', { name: '播放队列第 3 条', exact: true }).click(), 2)
  await expect(panel).toBeVisible()
  await page.locator('.stage').hover({ position: { x: 100, y: 100 } })
  await changeVideo(() => page.mouse.wheel(0, 240), 3)
  await expect(panel).toBeVisible()
  await page.getByRole('checkbox', { name: '连播', exact: true }).check()
  await changeVideo(() => seekVideo({ fromEnd: 0.1 }, true), 4)
  await expect(panel).toBeVisible()
  await page.getByRole('button', { name: '收起播放队列', exact: true }).click()
  await expect(panel).toHaveCount(0)
})

test('expands the playlist on the side selected in settings', async () => {
  test.setTimeout(testTimeout(45000))
  await prepareQueue(3)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await chooseOption('播放列表展开方向', '左侧')
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.queuePanelSide)
    .toBe('left')
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  const panel = page.locator('.queue-panel')
  await expect(panel).toHaveAttribute('data-side', 'left')
  await expect.poll(() => panel.evaluate((node) => node.getBoundingClientRect().left)).toBeLessThan(20)
  await expect
    .poll(() => panel.evaluate((node) => innerWidth - node.getBoundingClientRect().right))
    .toBeGreaterThan(200)
})

test('opens the playlist with the current row at the top', async () => {
  test.setTimeout(testTimeout(45000))
  await prepareQueue(20)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  const panel = page.getByRole('complementary', { name: '播放队列', exact: true })
  await changeVideo(() => panel.getByRole('button', { name: '播放队列第 6 条', exact: true }).click(), 5)
  await expect
    .poll(() =>
      panel.evaluate((node) => {
        const scroller = node.querySelector('.queue-scroll')!
        const row = node.querySelector('.queue-row.current')!
        return {
          offset: Math.round(row.getBoundingClientRect().top - scroller.getBoundingClientRect().top),
          scrollTop: Math.round(scroller.scrollTop)
        }
      })
    )
    .toEqual({ offset: 0, scrollTop: 5 * 72 })
  await page.getByRole('button', { name: '收起播放队列', exact: true }).click()
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.getByRole('button', { name: '继续回看', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '继续回看', exact: true }).click()
  await readyVideo(5)
  await pauseAtStart()
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  await expect
    .poll(() =>
      panel.evaluate((node) => {
        const scroller = node.querySelector('.queue-scroll')!
        const row = node.querySelector('.queue-row.current')!
        return {
          offset: Math.round(row.getBoundingClientRect().top - scroller.getBoundingClientRect().top),
          scrollTop: Math.round(scroller.scrollTop)
        }
      })
    )
    .toEqual({ offset: 0, scrollTop: 5 * 72 })
})

test('keeps the same fullscreen container through buttons, queue jumps, wheel, automatic advance and replay', async () => {
  test.setTimeout(testTimeout(90000))
  await prepareQueue(6)
  await delayPlaybackTransitions()
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false } })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo(0)
  const id = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!.id
  )
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), id)
  try {
    await page.getByRole('button', { name: '全屏', exact: true }).click()
    await expect
      .poll(() => page.evaluate(() => document.fullscreenElement?.className))
      .toContain('player-shell')
    await page.evaluate(() => {
      ;(window as any).__fullscreenNode = document.fullscreenElement
    })
    const stillFullscreen = async () => {
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              !!document.fullscreenElement && document.fullscreenElement === (window as any).__fullscreenNode
          )
        )
        .toBe(true)
      await expect(page.getByRole('button', { name: '退出全屏', exact: true })).toBeVisible()
    }
    await changeVideo(() => page.getByRole('button', { name: '下一条', exact: true }).click(), 1)
    await stillFullscreen()
    await changeVideo(() => page.getByRole('button', { name: '上一条', exact: true }).click(), 0)
    await stillFullscreen()
    await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
    await changeVideo(() => page.getByRole('button', { name: '播放队列第 3 条', exact: true }).click(), 2)
    await stillFullscreen()
    await page.locator('.stage').hover({ position: { x: 100, y: 100 } })
    await changeVideo(() => page.mouse.wheel(0, 240), 3)
    await stillFullscreen()
    await page.getByRole('checkbox', { name: '连播', exact: true }).check()
    await changeVideo(() => seekVideo({ fromEnd: 0.1 }, true), 4)
    await stillFullscreen()
    await changeVideo(() => page.getByRole('button', { name: '播放队列第 6 条', exact: true }).click(), 5)
    await seekVideo({ fromEnd: 0.1 }, true)
    await expect.poll(async () => (await invoke('snapshot')).data.playback.completed).toBe(true)
    await expect(page.getByRole('button', { name: '重新播放当前作品', exact: true })).toBeVisible()
    await readyVideo(5)
    await stillFullscreen()
    await changeVideo(() => page.getByRole('button', { name: '重新播放当前作品', exact: true }).click(), 5)
    await stillFullscreen()
    await page.getByRole('button', { name: '返回内容库', exact: true }).click()
    await expect(page.getByRole('heading', { name: '喜欢', exact: true })).toBeVisible()
    expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(false)
    await expect(page.locator('video,audio')).toHaveCount(0)
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.hide(), id)
  }
})

test('puts search above playback actions, removes decorative copy and returns smoothly without rebuilding or moving the library', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(80)
  await page.getByLabel('搜索内容', { exact: true }).fill('队列作品')
  await chooseOption('年份筛选', '2023 年')
  await chooseOption('月份筛选', '11 月')
  await expect(page.locator('.list-caption')).toContainText('80 条内容')
  await expect(page.getByLabel('内容排序')).toHaveCount(0)
  expect(await page.getByLabel('搜索内容').evaluate((node) => !!node.closest('.page-header'))).toBe(true)
  for (const name of ['顺序播放', '洗牌播放'])
    expect(
      await page.getByRole('button', { name, exact: true }).evaluate((node) => !!node.closest('.filter-bar'))
    ).toBe(true)
  await expect(page.locator('main')).not.toContainText(
    /YOUR COLLECTION|把喜欢整理好|重新遇见|个人喜欢内容管理|本地数据就绪/
  )
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const id = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!.id
  )
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), id)
  try {
    await page.locator('.library-scroll').evaluate((node) => {
      node.scrollTop = 600
      ;(window as any).__libraryNode = node
    })
    await expect.poll(() => page.locator('.library-scroll').evaluate((node) => node.scrollTop)).toBe(600)
    await screenshot(info.outputPath('library-clean.png'))
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), id)
    await page.getByRole('button', { name: '顺序播放', exact: true }).click()
    await readyVideo()
    await expect
      .poll(() => page.locator('.player-shell').evaluate((node) => getComputedStyle(node).opacity))
      .toBe('1')
    await page.evaluate(() => {
      const samples: { width: number; opacity: number }[] = []
      ;(window as any).__returnFrames = samples
      const frame = document.querySelector('.player-shell')!
      const until = performance.now() + 650
      const sample = () => {
        samples.push({
          width: frame.getBoundingClientRect().width,
          opacity: Number(getComputedStyle(frame).opacity)
        })
        if (performance.now() < until) requestAnimationFrame(sample)
      }
      sample()
    })
    await page.getByRole('button', { name: '返回内容库', exact: true }).click()
    await expect(page.getByRole('heading', { name: '喜欢', exact: true })).toBeVisible()
    const samples = await page.evaluate(
      () => (window as any).__returnFrames as { width: number; opacity: number }[]
    )
    expect(samples.some((sample) => sample.opacity > 0.05 && sample.opacity < 0.95)).toBe(true)
    expect(
      Math.max(...samples.map((sample) => sample.width)) - Math.min(...samples.map((sample) => sample.width))
    ).toBeLessThan(1)
    expect(
      await page.locator('.library-scroll').evaluate((node) => node === (window as any).__libraryNode)
    ).toBe(true)
    await expect.poll(() => page.locator('.library-scroll').evaluate((node) => node.scrollTop)).toBe(600)
    await expect(page.getByLabel('搜索内容')).toHaveValue('队列作品')
    await expect(page.getByRole('combobox', { name: '年份筛选', exact: true })).toHaveText('2023 年')
    await expect(page.getByRole('combobox', { name: '月份筛选', exact: true })).toHaveText('11 月')
    await expect(page.locator('video,audio')).toHaveCount(0)
    await screenshot(info.outputPath('library-return.png'))
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.hide(), id)
  }
})

test('cycles galleries with live holds and three-second static images, looping music and pinning manual changes', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(2, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false, speed: 2 } })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  const first = Date.now()
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  expect(Date.now() - first).toBeGreaterThan(2000) // slideshow timing is independent of music speed
  await readyVideo() // wraps from second image to the first live image
  expect((await invoke('snapshot')).data.playback).toMatchObject({ index: 0, completed: false })
  expect(await page.locator('audio').evaluate((node) => (node as HTMLAudioElement).loop)).toBe(true)
  await page.getByRole('button', { name: '下一张', exact: true }).click()
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  await page.getByRole('checkbox', { name: '连播', exact: true }).check()
  await page.waitForTimeout(6500) // longer than both image dwell and music duration
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  expect((await invoke('snapshot')).data.playback).toMatchObject({ index: 0, completed: false })
  const arrows = await page.evaluate(() => ({
    previous: document.querySelector('.previous-image')!.getBoundingClientRect().x,
    next: document.querySelector('.next-image')!.getBoundingClientRect().right,
    width: document.querySelector('.stage')!.getBoundingClientRect().width
  }))
  expect(arrows.previous).toBeLessThan(50)
  expect(arrows.next).toBeGreaterThan(arrows.width - 50)
  await screenshot(info.outputPath('gallery-pinned.png'))
  await page.getByRole('checkbox', { name: '轮播', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index, { timeout: 15000 }).toBe(1)
})

test('shows the matching still photo for two seconds after a live clip, pauses the rest and cancels it on manual navigation', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(2, true, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false, speed: 2 } })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.locator('video').evaluate((node) => {
    const timing = { ended: 0, changed: 0 }
    ;(window as any).__autoLiveTiming = timing
    node.addEventListener(
      'ended',
      () => {
        timing.ended = performance.now()
      },
      { once: true }
    )
    const observer = new MutationObserver(() => {
      if (document.querySelector('.gallery-image')) {
        timing.changed = performance.now()
        observer.disconnect()
      }
    })
    observer.observe(document.querySelector('.stage')!, { childList: true, subtree: true })
  })
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  const automaticHold = await page.evaluate(
    () => (window as any).__autoLiveTiming as { ended: number; changed: number }
  )
  expect(automaticHold.ended).toBeGreaterThan(0)
  expect(automaticHold.changed - automaticHold.ended).toBeGreaterThanOrEqual(1950)
  await page.getByRole('button', { name: '上一张', exact: true }).click()
  await readyVideo()
  await page.locator('video').evaluate((node) => {
    const v = node as HTMLVideoElement
    ;(window as any).__liveEvents = []
    ;(window as any).__liveMusic = document.querySelector('audio')
    v.addEventListener('ended', () =>
      (window as any).__liveEvents.push({ type: 'ended', at: performance.now() })
    )
    v.addEventListener('playing', () =>
      (window as any).__liveEvents.push({ type: 'playing', at: performance.now() })
    )
  })
  await seekVideo({ fromEnd: 0.1 })
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).ended))
    .toBe(true)
  await expect(page.locator('video')).toHaveClass('live-resting')
  await expect
    .poll(() => page.locator('.live-poster').evaluate((node) => getComputedStyle(node).opacity))
    .toBe('1')
  expect(await page.locator('.live-poster').getAttribute('src')).toBe('https://fixture.douyinpic.com/1.svg')
  await expect(page.getByRole('button', { name: '暂停播放', exact: true })).toBeVisible()
  expect(await page.locator('audio').evaluate((node) => (node as HTMLAudioElement).paused)).toBe(false)
  await expect
    .poll(() =>
      page.evaluate(() => {
        const events = (window as any).__liveEvents as { type: string; at: number }[]
        const ended = events.find((event) => event.type === 'ended')
        return !!ended && events.some((event) => event.type === 'playing' && event.at > ended.at)
      })
    )
    .toBe(true)
  const hold = await page.evaluate(() => {
    const events = (window as any).__liveEvents as { type: string; at: number }[]
    const ended = events.find((event) => event.type === 'ended')!
    return events.find((event) => event.type === 'playing' && event.at > ended.at)!.at - ended.at
  })
  expect(hold).toBeGreaterThanOrEqual(1950)
  expect(hold).toBeLessThan(3200)
  expect(await page.evaluate(() => document.querySelector('audio') === (window as any).__liveMusic)).toBe(
    true
  )
  await seekVideo({ fromEnd: 0.1 })
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).ended))
    .toBe(true)
  // The still-photo hold lasts only two seconds before the clip restarts; the
  // button's actionability wait can outlive it. Click synchronously so the pause
  // lands inside the hold instead of on the replayed clip.
  await page
    .getByRole('button', { name: '暂停播放', exact: true })
    .evaluate((node) => (node as HTMLButtonElement).click())
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).ended), {
      timeout: 5000
    })
    .toBe(true)
  await expect(page.locator('video')).toHaveClass('live-resting')
  expect(await page.locator('audio').evaluate((node) => (node as HTMLAudioElement).paused)).toBe(true)
  await screenshot(info.outputPath('live-hold.png'))
  await page.getByRole('button', { name: '开始播放', exact: true }).click()
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).ended))
    .toBe(false)
  await seekVideo({ fromEnd: 0.1 })
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).ended))
    .toBe(true)
  await page.getByRole('button', { name: '下一张', exact: true }).click()
  await page.waitForTimeout(2300)
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  expect((await invoke('snapshot')).data.playback).toMatchObject({ index: 0, completed: false })
})

test('uses the first motion frame when the still photo fails, keeping the live rest bounded and playable', async () => {
  await prepareQueue(1, true, true)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeMissingPhoto = true
  })
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false, speed: 2 } })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '下一张', exact: true }).click()
  await page.getByRole('button', { name: '上一张', exact: true }).click()
  await readyVideo()
  await page.locator('video').evaluate((node) => {
    const v = node as HTMLVideoElement,
      timing = { ended: 0, resumed: 0 }
    ;(window as any).__fallbackTiming = timing
    v.addEventListener(
      'ended',
      () => {
        timing.ended = performance.now()
      },
      { once: true }
    )
    v.addEventListener('playing', () => {
      if (timing.ended && !timing.resumed) timing.resumed = performance.now()
    })
  })
  await seekVideo({ fromEnd: 0.1 })
  await expect.poll(() => page.evaluate(() => (window as any).__fallbackTiming.ended > 0)).toBe(true)
  await expect
    .poll(() =>
      page.locator('video').evaluate((node) => {
        const v = node as HTMLVideoElement
        return v.paused && v.currentTime < 0.1 && getComputedStyle(v).opacity === '1'
      })
    )
    .toBe(true)
  await expect(page.getByRole('button', { name: '暂停播放', exact: true })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as any).__fallbackTiming.resumed > 0)).toBe(true)
  const timing = await page.evaluate(
    () => (window as any).__fallbackTiming as { ended: number; resumed: number }
  )
  expect(timing.resumed - timing.ended).toBeGreaterThanOrEqual(1950)
  expect((await invoke('snapshot')).data.playback.completed).toBe(false)
})

test('overlays expandable captions, selects speeds with a popup and highlights the seek rail without moving the layout', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(2, false, false, '这是用于验证超长文案展开和滚动的测试内容。'.repeat(130))
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  const geometry = await page.evaluate(() => {
    const stage = document.querySelector('.stage')!.getBoundingClientRect(),
      caption = document.querySelector('.media-caption')!.getBoundingClientRect(),
      footer = document.querySelector('.player-footer')!.getBoundingClientRect()
    return { stageBottom: stage.bottom, captionBottom: caption.bottom, footerTop: footer.top }
  })
  expect(geometry.captionBottom).toBeLessThanOrEqual(geometry.stageBottom + 0.5)
  expect(geometry.footerTop).toBeGreaterThanOrEqual(geometry.captionBottom - 0.5)
  await expect(page.locator('.caption-author')).toContainText('@测试作者')
  await expect(page.locator('.caption-author time')).toHaveAttribute('datetime', /2023-/)
  await page.getByRole('button', { name: '展开', exact: true }).click()
  await expect(page.locator('.media-caption')).toHaveClass(/expanded-overlay/)
  await expect(page.locator('.media-caption')).toHaveCSS('--caption-overlay-width', '900px')
  const overlayAlignment = await page.evaluate(() => {
    const author = document.querySelector('.media-caption .caption-author')!.getBoundingClientRect(),
      text = document.querySelector('.media-caption .caption-text')!.getBoundingClientRect(),
      stage = document.querySelector('.stage')!.getBoundingClientRect()
    return {
      authorLeft: author.left,
      textLeft: text.left,
      stageLeft: stage.left,
      background: getComputedStyle(document.querySelector('.media-caption')!).backgroundImage
    }
  })
  expect(Math.abs(overlayAlignment.authorLeft - overlayAlignment.textLeft)).toBeLessThan(1)
  expect(overlayAlignment.authorLeft - overlayAlignment.stageLeft).toBeCloseTo(24, 0)
  expect(overlayAlignment.background).toContain('linear-gradient')
  const captionText = page.locator('.caption-text'),
    initialCaptionWidth = await captionText.evaluate((node) => node.getBoundingClientRect().width),
    captionTextBox = (await captionText.boundingBox())!,
    stageBox = (await page.locator('.stage').boundingBox())!,
    textBox = (await captionText.locator('p').boundingBox())!
  // A plain click on the caption toggles playback instead of starting a resize.
  await page.mouse.click(textBox.x + 40, textBox.y + 20)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused))
    .toBe(false)
  await page.mouse.click(textBox.x + 40, textBox.y + 20)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused))
    .toBe(true)
  // The blank right side of the expanded caption band must pause too.
  const rightX = Math.min(captionTextBox.x + captionTextBox.width + 120, stageBox.x + stageBox.width - 40),
    rightY = captionTextBox.y + 20
  await page.mouse.click(rightX, rightY)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused))
    .toBe(false)
  await page.mouse.click(rightX, rightY)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused))
    .toBe(true)
  // Dragging straight after the press must work too: the cursor says the
  // handle is draggable, so a quick drag must not be cancelled as a click.
  const gripBox = (await page.locator('.caption-resize-column').boundingBox())!
  await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + 24)
  await page.mouse.down({ button: 'left' })
  await page.mouse.move(gripBox.x + gripBox.width / 2 + 100, gripBox.y + 24, { steps: 5 })
  await page.mouse.up({ button: 'left' })
  await expect
    .poll(() => captionText.evaluate((node) => node.getBoundingClientRect().width))
    .toBeGreaterThan(initialCaptionWidth + 80)
  await expect(page.locator('.media-caption')).toHaveCSS('--caption-overlay-width', /10\d\dpx/)
  await expect(page.locator('.caption-text')).toHaveClass(/expanded/)
  expect(
    await page
      .locator('.media-caption')
      .evaluate((node) => getComputedStyle(node).getPropertyValue('--caption-overlay-height'))
  ).toBe('')
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.captionOverlayWidth)
    .toBeGreaterThan(initialCaptionWidth + 80)
  // The 视频 badge is the height handle for videos, mirroring the 图文 badge.
  await expect(page.locator('.media-badge')).toHaveText('视频')
  const videoBadge = (await page.locator('.media-badge').boundingBox())!
  await page.mouse.move(videoBadge.x + videoBadge.width / 2, videoBadge.y + videoBadge.height / 2)
  await page.mouse.down({ button: 'left' })
  await page.waitForTimeout(320)
  await page.mouse.move(videoBadge.x + videoBadge.width / 2, videoBadge.y + videoBadge.height / 2 - 60, {
    steps: 5
  })
  await page.mouse.up({ button: 'left' })
  await expect
    .poll(() =>
      page
        .locator('.media-caption')
        .evaluate((node) => parseFloat(getComputedStyle(node).getPropertyValue('--caption-overlay-height')))
    )
    .toBeGreaterThan(300)
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.captionOverlayHeight)
    .toBeGreaterThan(300)
  await page.locator('.caption-text p').hover()
  await page.mouse.wheel(0, 240)
  await expect
    .poll(() => page.locator('.caption-text p').evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0)
  expect((await invoke('snapshot')).data.playback.index).toBe(0)
  await page.getByRole('button', { name: '收起', exact: true }).click()
  await expect.poll(() => page.locator('.caption-text p').evaluate((node) => node.scrollTop)).toBe(0)
  const speed = page.getByRole('button', { name: '倍速', exact: true })
  await speed.click()
  await expect(page.getByRole('menuitemradio')).toHaveText([
    '0.75x',
    '1.0x',
    '1.25x',
    '1.5x',
    '1.75x',
    '2.0x',
    '3.0x'
  ])
  await page.getByRole('menuitemradio', { name: '1.75x', exact: true }).click()
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).playbackRate))
    .toBe(1.75)
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.speed).toBe(1.75)
  await speed.click()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(speed).toHaveText('2.0x')
  await speed.click()
  await screenshot(info.outputPath('speed-menu.png'))
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '播放器', exact: true })).toBeVisible()
  await page.locator('.stage').hover({ position: { x: 100, y: 100 } })
  await expect
    .poll(() =>
      page.locator('.seek-track').evaluate((node) => Math.round(node.getBoundingClientRect().height))
    )
    .toBe(2)
  await screenshot(info.outputPath('seek-idle.png'))
  const slider = page.getByRole('slider', { name: '视频进度', exact: true }),
    box = (await slider.boundingBox())!
  await slider.hover()
  await expect
    .poll(() =>
      page.locator('.seek-track').evaluate((node) => Math.round(node.getBoundingClientRect().height))
    )
    .toBe(6)
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height / 2, { steps: 5 })
  expect(
    await slider.evaluate(
      (node) => Number((node as HTMLInputElement).value) / Number((node as HTMLInputElement).max)
    )
  ).toBeGreaterThan(0.65)
  await page.mouse.up()
  await expect
    .poll(() =>
      page
        .locator('video')
        .evaluate((node) => (node as HTMLVideoElement).currentTime / (node as HTMLVideoElement).duration)
    )
    .toBeCloseTo(0.7, 1)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).seeking))
    .toBe(false)
  await screenshot(info.outputPath('seek-hover.png'))
  await page.locator('.stage').hover({ position: { x: 100, y: 100 } })
  await expect
    .poll(() =>
      page.locator('.seek-track').evaluate((node) => Math.round(node.getBoundingClientRect().height))
    )
    .toBe(2)
  expect(await page.locator('.player-footer').evaluate((node) => node.getBoundingClientRect().top)).toBe(
    geometry.footerTop
  )
  await expect(page.getByRole('button', { name: '展开左栏', exact: true })).toHaveCount(0)
  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((win) =>
      win.webContents.getURL().startsWith('mylike://ui/')
    )!
    main.setSize(800, 640)
    main.webContents.setZoomFactor(1.5)
  })
  await speed.click()
  const menu = await page.getByRole('menu', { name: '播放倍速' }).boundingBox()
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  expect(menu!.x).toBeGreaterThanOrEqual(0)
  expect(menu!.y).toBeGreaterThanOrEqual(0)
  expect(menu!.x + menu!.width).toBeLessThanOrEqual(viewport.width + 1)
  expect(menu!.y + menu!.height).toBeLessThanOrEqual(viewport.height + 1)
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await expect(speed).toHaveText('0.75x')
})

test('resizes a gallery caption by long-pressing the 图文 badge', async () => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(1, true, false, '这是用于验证图文文案高度拖动的测试内容。'.repeat(120))
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false } })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await expect(page.locator('.media-badge')).toHaveText('图文')
  await page.getByRole('button', { name: '展开', exact: true }).click()
  await expect(page.locator('.media-caption')).toHaveClass(/expanded-overlay/)
  const caption = page.locator('.media-caption'),
    captionHeight = () =>
      caption.evaluate((node) =>
        parseFloat(getComputedStyle(node).getPropertyValue('--caption-overlay-height'))
      ),
    captionBottom = await caption.evaluate((node) => node.getBoundingClientRect().bottom),
    badge = (await page.locator('.media-badge').boundingBox())!
  // Long-press the 图文 badge, then drag upward to grow the caption while its
  // bottom edge stays anchored.
  await page.mouse.move(badge.x + badge.width / 2, badge.y + badge.height / 2)
  await page.mouse.down({ button: 'left' })
  await page.waitForTimeout(320)
  await page.mouse.move(badge.x + badge.width / 2, badge.y + badge.height / 2 - 80, { steps: 5 })
  await page.mouse.up({ button: 'left' })
  await expect.poll(captionHeight).toBeGreaterThan(300)
  expect(await caption.evaluate((node) => node.getBoundingClientRect().bottom)).toBeCloseTo(captionBottom, 0)
  const grown = await captionHeight()
  // Dragging down again must shrink it, not collapse the caption.
  const badgeAfterGrow = (await page.locator('.media-badge').boundingBox())!
  await page.mouse.move(
    badgeAfterGrow.x + badgeAfterGrow.width / 2,
    badgeAfterGrow.y + badgeAfterGrow.height / 2
  )
  await page.mouse.down({ button: 'left' })
  await page.waitForTimeout(320)
  await page.mouse.move(
    badgeAfterGrow.x + badgeAfterGrow.width / 2,
    badgeAfterGrow.y + badgeAfterGrow.height / 2 + 60,
    { steps: 5 }
  )
  await page.mouse.up({ button: 'left' })
  await expect.poll(captionHeight).toBeLessThan(grown - 40)
  await expect(page.locator('.media-caption')).toHaveClass(/expanded-overlay/)
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.captionOverlayHeight)
    .toBeLessThan(grown - 40)
})

test('opens long captions in a resizable side reader when selected', async () => {
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await chooseOption('长文案展开方式', '侧栏阅读')
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.captionExpansionMode)
    .toBe('side')
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await prepareQueue(1, false, false, '侧栏宽度应该可以拖动调整。'.repeat(100))
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.getByRole('button', { name: '展开', exact: true }).click()

  const reader = page.locator('.caption-reader-panel'),
    resizer = page.getByRole('separator', { name: '调整文案栏宽度' })
  await expect(reader).toBeVisible()
  await expect
    .poll(() =>
      reader.evaluate(async (node) => {
        const width = node.getBoundingClientRect().width
        await new Promise((resolve) => requestAnimationFrame(resolve))
        return Math.abs(node.getBoundingClientRect().width - width)
      })
    )
    .toBeLessThan(1)
  const initialWidth = await reader.evaluate((node) => node.getBoundingClientRect().width)
  const handle = (await resizer.boundingBox())!
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
  await page.mouse.down()
  await page.mouse.move(handle.x + handle.width / 2 - 60, handle.y + handle.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect
    .poll(() => reader.evaluate((node) => node.getBoundingClientRect().width))
    .toBeGreaterThan(initialWidth + 30)
  await expect(reader.locator('.caption-text')).toContainText('侧栏宽度应该可以拖动调整。')
  const closeReader = page.getByRole('button', { name: '收起文案', exact: true })
  const closeReaderBox = (await closeReader.boundingBox())!
  expect(Math.round(closeReaderBox.width)).toBeGreaterThanOrEqual(56)
  expect(Math.round(closeReaderBox.height)).toBeGreaterThanOrEqual(40)
  await closeReader.click({ position: { x: 4, y: 4 } })
  await expect(reader).toHaveCount(0)
  await page.getByRole('button', { name: '展开', exact: true }).click()
  await expect(reader).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(reader).toHaveCount(0)
})

test('opens text works in the original Folio 3D reader without playback chrome', async ({}, info) => {
  test.setTimeout(testTimeout(360000))
  await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeArticle = true
  })
  await useDoublePageText()
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  const article = page.locator('.article-view.folio-view')
  await expect(article).toBeVisible()
  const frameElement = article.locator('iframe.folio-frame')
  await expect(frameElement).toBeVisible()
  await expect(frameElement).toHaveAttribute('src', /folio\/index\.html$/)
  const title = (await invoke('snapshot')).data.playback.work.title
  const folioFrame = () =>
    page.frames().find((candidate) => /\/folio\/index\.html/.test(candidate.url()))
  // The embedded original Folio library boots its three.js shelf, then the MyLike
  // bridge typesets the markdown with Folio's own textbook.js / compose.js and opens it.
  await expect
    .poll(
      async () => {
        const frame = folioFrame()
        if (!frame) return false
        return frame
          .evaluate((wanted) => {
            const reader = (window as any).folio?.reader
            return Boolean(
              reader &&
              reader.isOpen &&
              reader.phase === 'reading' &&
              reader.meta?.title === wanted &&
              // the work's title page opens first (4 pages), while the body is
              // on its way; the full typeset book that replaces it has more
              reader.meta?.pages > 4
            )
          }, title)
          .catch(() => false)
      },
      { timeout: 90000, intervals: [250, 500, 1000] }
    )
    .toBe(true)
  const frame = folioFrame()!
  await expect.poll(() => frame.evaluate(() => document.body.dataset.mode)).toBe('reading')
  const meta = await frame.evaluate(() => {
    const reader = (window as any).folio.reader
    return {
      title: reader.meta.title,
      pages: reader.meta.pages,
      text: Boolean(reader.meta.text),
      style: reader.meta.text?.style,
      choice: reader.meta.text?.choice
    }
  })
  expect(meta.title).toBe(title)
  expect(meta.text).toBe(true)
  expect(meta.pages).toBeGreaterThan(3)
  // The app sets text works the way the original Folio page looks: the Modern
  // style at its smallest face and tightest leading over the broadest measure,
  // and no running title over the pages.
  expect(meta.style).toBe('modern')
  expect(meta.choice).toMatchObject({ style: 'modern', size: 0, lead: 0, wide: 0, head: false, front: 'title' })
  // Douyin writes line breaks inside a paragraph as literal `<br/>`: the bridge
  // joins them back into lines before typesetting, so Folio sets one block of
  // text per paragraph instead of a hard break on every source line. The
  // article's title and author head the title page, and its pictures travel
  // with the book into the typesetter.
  const source = await frame.evaluate(async () => {
    const storePath = './js/store.js'
    const store = await import(storePath)
    const meta = (window as any).folio.reader.meta
    const made = (await store.getMade(meta.id)) as { src?: Blob; pictures?: { url: string }[] } | null
    return {
      text: made?.src ? await made.src.text() : '',
      pictures: (made?.pictures || []).map((p) => p.url)
    }
  })
  expect(source.text).not.toMatch(/<br/i)
  expect(source.text).toContain('所有政权的长期统治，都离不开稳定的经济基础。')
  expect(source.text).toContain(`title: ${title}`)
  expect(source.text).toContain('author: 测试作者')
  expect(source.pictures).toContain('https://fixture.douyinpic.com/1.svg')
  // The article's cover is printed under the title on the title page (and on the book's boards).
  expect(source.pictures).toContain('mylike:cover')
  // Original Folio reader chrome: the page tray over the 3D WebGL stage.
  await expect(frame.locator('#tray')).toBeVisible()
  // The interface is in Chinese (js/zh.js).
  await expect(frame.locator('#tray')).toHaveAttribute('aria-label', '页面与工具')
  await expect(frame.locator('#rb-close')).toHaveAttribute('aria-label', '返回')
  await expect(frame.locator('#rb-next')).toHaveAttribute('aria-label', '下一页')
  await expect(frame.locator('#rb-prev')).toHaveAttribute('aria-label', '上一页')
  await expect(frame.locator('#light-btn')).toHaveAttribute('aria-label', '灯光与房间')
  const stage = await frame.evaluate(() => {
    const canvas = document.getElementById('stage') as HTMLCanvasElement
    const rect = canvas.getBoundingClientRect()
    return {
      width: canvas.width,
      height: canvas.height,
      cssWidth: rect.width,
      cssHeight: rect.height
    }
  })
  expect(stage.cssWidth).toBeGreaterThan(300)
  expect(stage.cssHeight).toBeGreaterThan(300)
  // The tray shows the current spread; the next/previous buttons turn leaves.
  const spread = () =>
    frame.evaluate(() => ({
      left: document.getElementById('rb-left')?.textContent ?? '',
      right: document.getElementById('rb-right')?.textContent ?? '',
      s: (window as any).folio.reader.s
    }))
  const first = await spread()
  expect(first.left).not.toBe('')
  // The leaf-turn animation runs on the WebGL frame clock, which is slow on
  // software-rendered CI, so give each turn plenty of time to land.
  const turnTimeout = 90_000
  await frame.locator('#rb-next').click()
  await expect
    .poll(async () => (await spread()).s, { timeout: turnTimeout })
    .toBeGreaterThan(first.s)
  await expect(frame.locator('#rb-prev')).toBeEnabled()
  await frame.locator('#rb-prev').click()
  await expect.poll(async () => (await spread()).s, { timeout: turnTimeout }).toBe(first.s)
  // Arrow keys turn the Folio pages and never change the MyLike queue work.
  await frame.locator('#rb-pages').focus()
  await page.keyboard.press('ArrowRight')
  await expect
    .poll(async () => (await spread()).s, { timeout: turnTimeout })
    .toBeGreaterThan(first.s)
  await page.keyboard.press('ArrowLeft')
  await expect.poll(async () => (await spread()).s, { timeout: turnTimeout }).toBe(first.s)
  expect((await invoke('snapshot')).data.playback.index).toBe(0)
  // 文字作品共用播放页：底部的播放/暂停按钮保留（用来控制背景音乐），
  // 但不会有视频进度条或图集分段进度条。
  await expect(page.getByRole('button', { name: /^(暂停播放|开始播放)$/ })).toHaveCount(1)
  await expect(page.locator('.seek-bar')).toHaveCount(0)
  await expect(page.locator('.gallery-progress')).toHaveCount(0)
  // Original light and room panel, now in Chinese.
  await frame.locator('#light-btn').click()
  await expect(frame.locator('#light-pop')).toBeVisible()
  await expect(frame.locator('#light-pop')).toHaveAttribute('aria-label', '灯光与房间')
  await expect(frame.locator('#lp-dark')).toHaveAttribute('aria-label', '暗色纸张')
  await frame.locator('#light-btn').click()
  await expect(frame.locator('#light-pop')).toBeHidden()
  // Folio's own Aa panel is translated as well, and its size and leading
  // sliders are the one place type size and leading are changed.
  await frame.locator('#type-btn').click()
  await expect(frame.locator('#panel-name')).toHaveText('版式')
  await expect(frame.locator('#ty-steps input[data-k="size"]')).toHaveAttribute('aria-label', '字号')
  await expect(frame.locator('#ty-steps input[data-k="lead"]')).toHaveAttribute('aria-label', '行距')
  await expect(frame.locator('#ty-steps input[data-k="wide"]')).toHaveAttribute('aria-label', '版心')
  await expect(frame.locator('#panel-body')).toContainText('段间留空')
  await expect(frame.locator('#panel-body')).toContainText('每页显示标题')
  const choiceOf = () =>
    frame.evaluate(() => {
      const reader = (window as any).folio.reader
      return reader.isOpen && reader.phase === 'reading' ? (reader.meta.text?.choice ?? null) : null
    })
  const setStep = (key: 'size' | 'lead', value: number) =>
    frame.locator(`#ty-steps input[data-k="${key}"]`).evaluate((el: HTMLInputElement, v: number) => {
      el.value = String(v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }, value)
  // A move of the sliders re-sets the book through Folio's own reset. (A step
  // equal to the style's own — leading 1 — is left out of the tidy choice, so
  // it reads as the style's default.)
  await setStep('size', 1)
  await expect
    .poll(async () => (await choiceOf())?.size ?? null, { timeout: 120_000, intervals: [250, 500, 1000] })
    .toBe(1)
  await setStep('lead', 1)
  await expect
    .poll(async () => (await choiceOf())?.lead ?? 1, { timeout: 120_000, intervals: [250, 500, 1000] })
    .toBe(1)
  // Back to the original page's setting for the rest of the run.
  await setStep('size', 0)
  await expect
    .poll(async () => (await choiceOf())?.size ?? null, { timeout: 120_000, intervals: [250, 500, 1000] })
    .toBe(0)
  await setStep('lead', 0)
  await expect
    .poll(async () => (await choiceOf())?.lead ?? null, { timeout: 120_000, intervals: [250, 500, 1000] })
    .toBe(0)
  await frame.locator('#panel-close').click()
  await expect(frame.locator('#panel')).toBeHidden()
  await screenshot(info.outputPath('article-view.png'))
  // A spread of body text: the small, tight page the app sets, without a
  // running title over it.
  await frame.locator('#rb-next').click()
  await expect
    .poll(async () => (await spread()).s, { timeout: turnTimeout })
    .toBeGreaterThan(first.s)
  // The front matter (half-title, title page…) has roman numerals; the body
  // begins at the first arabic page.
  for (let i = 0; i < 5; i++) {
    const label = ((await frame.locator('#rb-left').textContent()) || '').trim()
    if (/^\d+$/.test(label)) break
    const before = (await spread()).s
    await frame.locator('#rb-next').click()
    await expect.poll(async () => (await spread()).s, { timeout: turnTimeout }).toBeGreaterThan(before)
  }
  const body = await frame.evaluate(() => {
    const reader = (window as any).folio.reader
    return { head: reader.meta.text?.choice?.head, style: reader.meta.text?.style }
  })
  expect(body).toEqual({ head: false, style: 'modern' })
  await screenshot(info.outputPath('article-view-body.png'))
  for (let i = 0; i < 6; i++) {
    const s = (await spread()).s
    if (s <= first.s) break
    await frame.locator('#rb-prev').click()
    await expect.poll(async () => (await spread()).s, { timeout: turnTimeout }).toBeLessThan(s)
  }
  await expect.poll(async () => (await spread()).s, { timeout: turnTimeout }).toBe(first.s)
  // Moving the type size on a body spread whose facing page is the title page
  // keeps that spread; it never falls back to the cover.
  await frame.locator('#rb-next').click()
  await expect
    .poll(async () => (await spread()).s, { timeout: turnTimeout })
    .toBeGreaterThan(first.s)
  const titleSpread = (await spread()).s
  await frame.locator('#type-btn').click()
  await expect(frame.locator('#panel-name')).toHaveText('版式')
  await setStep('size', 1)
  await expect
    .poll(async () => (await choiceOf())?.size ?? null, { timeout: 120_000, intervals: [250, 500, 1000] })
    .toBe(1)
  expect((await spread()).s).toBe(titleSpread)
  await setStep('size', 0)
  await expect
    .poll(async () => (await choiceOf())?.size ?? null, { timeout: 120_000, intervals: [250, 500, 1000] })
    .toBe(0)
  expect((await spread()).s).toBe(titleSpread)
  await frame.locator('#panel-close').click()
  await frame.locator('#rb-prev').click()
  await expect.poll(async () => (await spread()).s, { timeout: turnTimeout }).toBe(first.s)
  // The author on the title page: a right click copies the name, a left click
  // opens the author's profile (as MyLike's own text reader did).
  let authorAt: [number, number] = [0, 0]
  await expect
    .poll(
      async () => {
        const point = await frame.evaluate(async () => {
          const textPath = './js/text.js'
          const { boxes } = await import(textPath)
          const reader = (window as any).folio.reader
          const t = reader?.isOpen ? reader.text?.words(1) : null
          if (!t) return null
          const k = t.str.indexOf('测试作者')
          if (k < 0) return null
          const b = boxes(t, k, k + 4)[0]
          if (!b) return null
          return reader.pagePx(1, (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2)
        })
        if (point) authorAt = point as [number, number]
        return point !== null
      },
      { timeout: 60000, intervals: [250, 500, 1000] }
    )
    .toBe(true)
  const frameBox = (await frameElement.boundingBox())!
  const authorX = frameBox.x + authorAt[0]
  const authorY = frameBox.y + authorAt[1]
  const notices = () =>
    page.locator('.notice[role="status"], .notice[role="alert"]').allTextContents()
  await page.mouse.click(authorX, authorY, { button: 'right' })
  await expect
    .poll(notices, { timeout: 15000 })
    .toEqual(expect.arrayContaining([expect.stringContaining('作者“测试作者”已复制。')]))
  await page.mouse.click(authorX, authorY)
  await expect
    .poll(notices, { timeout: 20000 })
    .toEqual(
      expect.arrayContaining([expect.stringMatching(/(?:正在读取|无法读取|已打开)作者“测试作者”/)])
    )
  expect((await spread()).s).toBe(first.s)
  // Folio's Back button hands control back to MyLike instead of the Folio shelf.
  await frame.locator('#rb-close').click()
  await expect(article).toHaveCount(0)
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeVisible()
})

test('keeps the reader past the title page when the article body arrives late', async () => {
  test.setTimeout(testTimeout(480000))
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeArticle = true
  })
  await useDoublePageText()
  await prepareQueue(1)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  const article = page.locator('.article-view.folio-view')
  await expect(article).toBeVisible()
  const folioFrame = () =>
    page.frames().find((candidate) => /\/folio\/index\.html/.test(candidate.url()))
  // Wait for the reader to be reading the opened work: the frame stays warm
  // for the works sent to it afterwards.
  await expect
    .poll(
      async () => {
        const current = folioFrame()
        if (!current) return false
        return current
          .evaluate(() => {
            const reader = (window as any).folio?.reader
            return Boolean(reader && reader.isOpen && reader.phase === 'reading')
          })
          .catch(() => false)
      },
      { timeout: 120000, intervals: [250, 500, 1000] }
    )
    .toBe(true)
  const frame = folioFrame()!
  // A text work whose body the platform has not returned yet: the reader
  // stands it up on its waiting title page (title + author, front matter only).
  const lateId = '9000000000000000001'
  const send = (book: {
    id: string
    title: string
    author: string
    markdown: string
    cover: string
    date: string
  }) =>
    page.evaluate((payload) => {
      const el = document.querySelector('iframe.folio-frame') as HTMLIFrameElement | null
      el?.contentWindow?.postMessage({ type: 'mylike:open', book: payload }, '*')
    }, book)
  const coverUrl = `mylike://cover/?url=${encodeURIComponent('https://fixture.douyinpic.com/cover.svg')}`
  await send({
    id: lateId,
    title: '迟到的正文',
    author: '测试作者',
    markdown: '',
    cover: coverUrl,
    date: ''
  })
  const isWaiting = () =>
    frame
      .evaluate(() => {
        const reader = (window as any).folio?.reader
        return Boolean(
          reader &&
            reader.isOpen &&
            reader.phase === 'reading' &&
            reader.meta?.mylikePending === true &&
            reader.meta?.pages <= 4
        )
      })
      .catch(() => false)
  await expect.poll(isWaiting, { timeout: 120000, intervals: [250, 500, 1000] }).toBe(true)
  // While the body is still on its way the cover is already imported: the
  // article's cover prints on the waiting title page, and the book's outer
  // cover is Folio's own stamped cloth binding in colours close to that cover.
  const waitingCover = await frame.evaluate(async () => {
    const reader = (window as any).folio.reader
    const storePath = './js/store.js'
    const store = await import(storePath)
    const made = await store.getMade(reader.meta.id)
    return {
      coverMode: reader.meta.look?.coverMode,
      cloth: reader.meta.look?.cloth,
      cover: reader.meta.mylikeCover,
      pictures: ((made?.pictures || []) as { url: string }[]).map((p) => p.url)
    }
  })
  expect(waitingCover.coverMode).toBe('cloth')
  expect(waitingCover.cloth).toMatch(/^#[0-9a-f]{6}$/i)
  expect(waitingCover.cover).toBe(coverUrl)
  expect(waitingCover.pictures).toContain('mylike:cover')
  const spreadNow = () => frame.evaluate(() => Math.round((window as any).folio.reader.s))
  const turnTimeout = 90_000
  // Turn past the title page while the body is still on its way (the same
  // turn as a click on the page's right half while the chrome is hidden).
  await frame.evaluate(() => (window as any).folio.reader.next())
  await expect.poll(spreadNow, { timeout: turnTimeout }).toBeGreaterThan(0)
  // The body arrives: the full article is set into the same book, and the
  // reader keeps its leaf past the title page instead of being sent back.
  const body = '所有政权的长期统治，都离不开稳定的经济基础。\n\n' + '长文测试段落。\n\n'.repeat(80)
  await send({
    id: lateId,
    title: '迟到的正文',
    author: '测试作者',
    markdown: body,
    cover: coverUrl,
    date: ''
  })
  const isFull = () =>
    frame
      .evaluate(() => {
        const reader = (window as any).folio?.reader
        return Boolean(
          reader &&
            reader.isOpen &&
            reader.phase === 'reading' &&
            !reader.meta?.mylikePending &&
            reader.meta?.pages > 4
        )
      })
      .catch(() => false)
  await expect.poll(isFull, { timeout: 180000, intervals: [250, 500, 1000] }).toBe(true)
  const state = await frame.evaluate(async () => {
    const reader = (window as any).folio.reader
    const storePath = './js/store.js'
    const store = await import(storePath)
    const made = await store.getMade(reader.meta.id)
    return {
      title: reader.meta.title,
      pages: reader.meta.pages,
      front: Number(reader.meta.text?.front) || 0,
      coverMode: reader.meta.look?.coverMode,
      pictures: ((made?.pictures || []) as { url: string }[]).map((p) => p.url)
    }
  })
  expect(state.title).toBe('迟到的正文')
  expect(state.pages).toBeGreaterThan(4)
  // The cover imported for the waiting copy stays on the full book.
  expect(state.coverMode).toBe('cloth')
  expect(state.pictures).toContain('mylike:cover')
  // The turned leaf is kept: the reader opens on the body's first spread
  // instead of jumping back to the title page.
  const bodySpread = Math.max(1, Math.floor((state.front + 1) / 2))
  await expect.poll(spreadNow, { timeout: turnTimeout }).toBe(bodySpread)
})

test('confirms a single unlike from playback, pauses media and retains the fixed queue metadata', async () => {
  const { accountId } = await prepareQueue()
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '取消当前点赞', exact: true }).click()
  expect(await page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused)).toBe(true)
  const before = (await invoke('snapshot')).data.playback
  const modal = page.getByRole('dialog', { name: '取消抖音点赞' })
  await expect(modal).toContainText('1 条作品')
  await modal.getByRole('button', { name: '确认取消抖音点赞', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.unlike?.status).toBe('completed')
  const after = (await invoke('snapshot')).data
  expect(after.unlike).toMatchObject({ success: 1, unknown: 0, mode: 'single' })
  expect(after.playback).toMatchObject({ queueId: before.queueId, total: 3 })
  expect(after.playback.work.id).toBe(before.work.id)
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  expect(
    new URLSearchParams(await app.evaluate(() => (globalThis as any).__mylikeUnlikeBody)).get('aweme_id')
  ).toBe(before.work.id)
  await expect(page.getByRole('button', { name: /点赞任务/ })).toHaveCount(0)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  await expect(page.getByRole('heading', { name: '连接与任务' })).toBeVisible()
  await expect(page.getByLabel('取消点赞任务')).toContainText('已完成 1')
  expect(await page.locator('video,audio').count()).toBe(0)
})

test('fills the app with media, collapses navigation without reloading video, and keeps controls below it at small window sizes', async ({}, info) => {
  await prepareQueue(6)
  const prefs = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...prefs, continuous: false } })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await expect
    .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
    .toBeLessThan(1)
  await page.evaluate(() => {
    ;(window as any).__layoutVideo = document.querySelector('video')
  })
  for (const [width, height] of [
    [1280, 880],
    [800, 640]
  ]) {
    await app.evaluate(
      ({ BrowserWindow }, size) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL().startsWith('mylike://ui/'))!
          .setSize(size[0]!, size[1]!),
      [width, height]
    )
    await expect
      .poll(async () =>
        page.locator('.player-view').evaluate((node) => Math.round(node.getBoundingClientRect().width))
      )
      .toBeLessThanOrEqual(width! + 1)
    const layout = await page.evaluate(() => {
      const player = document.querySelector('.player-view')!.getBoundingClientRect(),
        media = document.querySelector('.stage')!.getBoundingClientRect(),
        footer = document.querySelector('.player-footer')!.getBoundingClientRect()
      return {
        playerX: player.x,
        playerWidth: player.width,
        viewport: innerWidth,
        mediaRatio: media.height / player.height,
        stageTop: media.top,
        footerHeight: footer.height,
        headingHeight: document.querySelector('.player-heading')!.getBoundingClientRect().height,
        footerTop: footer.top,
        stageBottom: media.bottom,
        overflow: document.documentElement.scrollWidth > innerWidth
      }
    })
    expect(layout.playerX).toBeLessThan(1)
    expect(layout.playerWidth).toBeGreaterThanOrEqual(layout.viewport - 1)
    expect(layout.mediaRatio).toBeGreaterThan(0.93)
    expect(layout.stageTop).toBeLessThan(1)
    expect(layout.headingHeight).toBeLessThanOrEqual(30)
    expect(layout.footerHeight).toBeLessThanOrEqual(38)
    expect(layout.footerTop).toBeGreaterThanOrEqual(layout.stageBottom - 1)
    expect(layout.overflow).toBe(false)
    for (const label of ['显示播放队列', '查看评论', '取消当前点赞', '全屏'])
      expect(
        (await page.getByRole('button', { name: label, exact: true }).boundingBox())!.y
      ).toBeGreaterThanOrEqual(layout.footerTop)
  }
  await screenshot(info.outputPath('player-full-width-small.png'))
  await expect(page.getByRole('button', { name: '展开左栏', exact: true })).toHaveCount(0)
  await expect
    .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
    .toBeLessThan(1)
  expect(await page.evaluate(() => document.querySelector('video') === (window as any).__layoutVideo)).toBe(
    true
  )
  await expect(page.locator('.sidebar-region')).toHaveAttribute('inert', '')
  await expect
    .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
    .toBeLessThan(1)
  if (await page.getByRole('button', { name: '暂停播放', exact: true }).count())
    await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.getByLabel('视频进度', { exact: true }).focus()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0)
  await page.locator('.stage').hover()
  await page.mouse.wheel(0, 240)
  await page.mouse.wheel(0, 240)
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(1)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect
    .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
    .toBeGreaterThan(150)
})

for (const kind of ['video', 'image', 'live'] as const) {
  test(`contains portrait ${kind} within the viewport while resizing, opening navigation and zooming`, async ({}, info) => {
    test.setTimeout(testTimeout(60000))
    await prepareQueue(1, kind !== 'video', true)
    await page.getByRole('button', { name: '顺序播放', exact: true }).click()
    if (kind === 'image') {
      await readyVideo()
      await page.getByRole('button', { name: '下一张', exact: true }).click()
      await expect
        .poll(() =>
          page.locator('.gallery-image').evaluate((node) => (node as HTMLImageElement).naturalHeight)
        )
        .toBe(1920)
    } else {
      await readyVideo()
      expect(await page.locator('video').evaluate((node) => (node as HTMLVideoElement).videoHeight)).toBe(
        1920
      )
    }
    await page.evaluate(() => {
      const v = document.querySelector('video')
      if (v) {
        v.pause()
        v.loop = true
      }
    })
    const check = async () =>
      expect(async () => {
        const layout = await page.evaluate(() => {
          const selectors = [
            '.player-shell',
            '.player-view',
            '.player-body',
            '.stage',
            '.player-footer',
            'video,.gallery-image'
          ]
          return {
            width: innerWidth,
            height: innerHeight,
            scrollWidth: document.documentElement.scrollWidth,
            scrollHeight: document.documentElement.scrollHeight,
            boxes: selectors.map((selector) => {
              const node = document.querySelector(selector)!
              const r = node.getBoundingClientRect()
              return {
                selector,
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
                right: r.right,
                bottom: r.bottom
              }
            }),
            fit: getComputedStyle(document.querySelector('video,.gallery-image')!).objectFit,
            controls: Array.from(
              document.querySelectorAll(
                '.playback-controls button,.playback-controls select,.playback-controls input'
              )
            )
              .filter((node) => !(node as HTMLInputElement).disabled)
              .map((node) => {
                const r = node.getBoundingClientRect()
                return { x: r.x, y: r.y, right: r.right, bottom: r.bottom }
              })
          }
        })
        expect(layout.scrollHeight, 'portrait content must not expand the app row').toBeLessThanOrEqual(
          layout.height + 1
        )
        expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width + 1)
        for (const box of [...layout.boxes, ...layout.controls]) {
          expect(box.x).toBeGreaterThanOrEqual(-1)
          expect(box.y).toBeGreaterThanOrEqual(-1)
          expect(box.right).toBeLessThanOrEqual(layout.width + 1)
          expect(box.bottom, JSON.stringify(box)).toBeLessThanOrEqual(layout.height + 1)
        }
        const media = layout.boxes.at(-1)!,
          area = layout.boxes.find((box) => box.selector === '.stage')!
        expect(media.x).toBeCloseTo(area.x, 0)
        expect(media.y).toBeCloseTo(area.y, 0)
        expect(media.width).toBeCloseTo(area.width, 0)
        expect(media.height).toBeCloseTo(area.height, 0)
        expect(area.height).toBeGreaterThan(100)
        expect(layout.fit).toBe('contain')
      }).toPass({ timeout: testTimeout(5000) })
    for (const zoom of [1, 1.25, 1.5]) {
      await app.evaluate(({ BrowserWindow }, zoom) => {
        const win = BrowserWindow.getAllWindows().find((w) =>
          w.webContents.getURL().startsWith('mylike://ui/')
        )!
        win.setSize(800, 640)
        win.webContents.setZoomFactor(zoom)
      }, zoom)
      await check()
      await expect(page.getByRole('button', { name: '展开左栏', exact: true })).toHaveCount(0)
      await expect
        .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
        .toBeLessThan(1)
      await check()
      await expect(page.locator('.sidebar-region')).toHaveAttribute('inert', '')
      await expect
        .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
        .toBeLessThan(1)
    }
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().startsWith('mylike://ui/')
      )!
      win.webContents.setZoomFactor(1)
      win.setSize(1280, 880)
      win.showInactive()
    })
    await check()
    await page.getByRole('button', { name: '全屏', exact: true }).click()
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await check()
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
    await screenshot(info.outputPath(`portrait-${kind}.png`))
  })
}

test('allows starting and changing playback during a background unlike without cancelling its pending write', async () => {
  const { accountId, ids } = await prepareQueue(6)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldUnlike = true
  })
  expect((await invoke('unlikeStart', { accountId, workIds: ids.slice(0, 2), mode: 'batch' })).ok).toBe(true)
  await expect.poll(() => app.evaluate(() => (globalThis as any).__mylikeUnlikeCount)).toBe(1)
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await expect(page.getByRole('region', { name: '播放器', exact: true })).toBeVisible()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeReleaseUnlike()
  })
  await readyVideo()
  await expect.poll(() => app.evaluate(() => (globalThis as any).__mylikeUnlikeCount)).toBe(2)
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldUnlike = false
    ;(globalThis as any).__mylikeReleaseUnlike()
  })
  await readyVideo(1)
  await expect.poll(async () => (await invoke('snapshot')).data.unlike.status).toBe('completed')
  const state = (await invoke('snapshot')).data
  expect(state.unlike).toMatchObject({ success: 2, unknown: 0 })
  expect(state.playback.total).toBe(6)
  expect(state.playback.index).toBeGreaterThanOrEqual(1)
  expect((await invoke('query', { accountId })).data.total).toBe(4)
  expect(
    await page.locator('video').evaluate((node) => (node as HTMLVideoElement).error?.code ?? null)
  ).toBeNull()
})

test('cancels an unfinished media request when leaving playback without waiting for the platform timeout', async () => {
  const { ids } = await prepareQueue()
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__mylikeDelayDetail = id
    ;(globalThis as any).__mylikeDetailDelayMs = 25000
  }, ids[2]!)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await expect
    .poll(() =>
      app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/aweme/detail/'))
      )
    )
    .toBe(true)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.getByRole('heading', { name: '喜欢' })).toBeVisible()
  await expect.poll(async () => (await invoke('snapshot')).data.busy, { timeout: 3000 }).toBe(false)
  await expect(page.locator('video,audio')).toHaveCount(0)
})

test('keeps dashboard totals independent of filters, plays the whole account and clears data on account switch', async ({}, info) => {
  const { accountId } = await prepareQueue(6)
  await page.getByLabel('搜索内容').fill('队列作品 1')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await expect(page.getByRole('heading', { name: '仪表盘', exact: true })).toBeVisible()
  await expect(page.getByRole('group', { name: '本地内容', exact: true })).toContainText('6')
  await expect(page.getByRole('group', { name: '视频', exact: true })).toContainText('6')
  await expect(page.locator('.recent-work')).toHaveCount(4)
  await screenshot(info.outputPath('dashboard-dark.png'))
  await page.getByRole('button', { name: '洗牌回看', exact: true }).click()
  await readyVideo()
  expect((await invoke('snapshot')).data.playback).toMatchObject({ total: 6, mode: 'shuffle' })
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.getByRole('heading', { name: '仪表盘', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '继续播放', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '浏览内容', exact: true }).click()
  await expect(page.getByLabel('搜索内容')).toHaveValue('队列作品 1')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.getByLabel('搜索内容').fill('')
  await expect(page.locator('.list-caption')).toContainText('6 条内容')
  await screenshot(info.outputPath('library-refresh.png'))
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  const second = await invoke('createAccount', { name: '空账号' })
  expect(second.ok).toBe(true)
  await expect(page.getByRole('combobox', { name: '当前账号', exact: true })).toHaveText('空账号(未核验)')
  await expect(page.getByRole('group', { name: '本地内容', exact: true })).toContainText('0')
  await expect(page.locator('.recent-work')).toHaveCount(0)
  expect((await invoke('libraryOverview', { accountId })).error.code).toBe('ACCOUNT_CHANGED')
  await page.getByRole('button', { name: '切换主题', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(800, 640))
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  await screenshot(info.outputPath('dashboard-light-small.png'))
})

test('shows a concise dashboard onboarding entry without starting a browser or task', async ({}, info) => {
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await expect(page.getByRole('heading', { name: '开始整理你的喜欢', exact: true })).toBeVisible()
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
  await screenshot(info.outputPath('dashboard-empty.png'))
  await page.locator('.dashboard-welcome').getByRole('button', { name: '添加账号', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
})

test('matches custom window controls to light mode and playback, scopes collection to the library and shows real metadata usage', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  const { accountId } = await prepareQueue(3)
  const controls = page.locator('.window-controls')
  const controlSurface = () => controls.evaluate((node) => getComputedStyle(node).backgroundColor)
  const windowBackground = () =>
    app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
        .getBackgroundColor()
        .toLowerCase()
    )
  if (process.platform === 'win32') {
    await expect(controls).toHaveCount(1)
    const publishWindowState = (window: boolean, maximized: boolean) =>
      app.evaluate(
        ({ BrowserWindow }, { channel, window, maximized }) =>
          BrowserWindow.getAllWindows()
            .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
            .webContents.send(channel, { player: true, window, maximized }),
        { channel: TOP_CONTROLS_VISIBILITY, window, maximized }
      )
    await publishWindowState(true, false)
    await expect(controls).toHaveCSS('opacity', '1')
    await expect(page.locator('.window-bar')).toHaveCSS('-webkit-app-region', 'no-drag')
    await expect(page.locator('.window-drag-space')).toHaveCSS('-webkit-app-region', 'drag')
    await controls.getByRole('button', { name: '最大化窗口' }).hover()
    await expect(controls.getByRole('button', { name: '最大化窗口' })).toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)'
    )
    await controls.getByRole('button', { name: '最大化窗口' }).click()
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
            .isMaximized()
        )
      )
      .toBe(true)
    await publishWindowState(true, true)
    await controls.getByRole('button', { name: '还原窗口' }).click()
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
            .isMaximized()
        )
      )
      .toBe(false)
    await publishWindowState(false, false)
  }
  const theme = page.getByRole('button', { name: '切换主题', exact: true })
  expect(await theme.evaluate((node) => !!node.closest('.sidebar-account-area'))).toBe(true)
  await theme.click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  if (process.platform === 'win32') {
    await expect.poll(controlSurface).toBe('rgb(238, 240, 244)')
    await expect.poll(windowBackground).toBe('#eef0f4')
  }
  expect(
    await theme.evaluate(
      (node) =>
        node.getBoundingClientRect().bottom <=
        document.querySelector('.account-section')!.getBoundingClientRect().top
    )
  ).toBe(true)
  for (const tab of ['仪表盘', '连接与任务', '设置']) {
    await page.getByRole('button', { name: tab, exact: true }).click()
    await expect(page.locator('.page-header .collection-controls')).toHaveCount(0)
  }
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  const overview = (await invoke('libraryOverview', { accountId })).data
  expect(overview.metadataBytes).toBeGreaterThan(0)
  expect(overview.metadataBytes).toBe((await invoke('dataInfo', { accountId })).data.metadataBytes)
  await expect(page.getByRole('group', { name: '数据占用', exact: true })).toContainText(/MB/)
  await expect(page.getByRole('group', { name: '其中实况', exact: true })).toHaveCount(0)
  await screenshot(info.outputPath('dashboard-usage-light.png'))
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.locator('.page-header .collection-controls')).toBeVisible()
  await screenshot(info.outputPath('library-light.png'))
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.playback).not.toBeNull()
  await expect(page.locator('.player-shell.is-active')).toBeVisible()
  await page.getByLabel('当前视频').evaluate((node) => {
    if (!(node instanceof HTMLVideoElement)) throw new Error('Current video element is missing.')
    node.pause()
  })
  if (process.platform === 'win32') {
    await expect.poll(controlSurface).toBe('rgb(209, 212, 219)')
    await expect.poll(windowBackground).toBe('#d1d4db')
    await expect(controls.locator('button').first()).toHaveCSS('color', 'rgb(36, 42, 54)')
  }
  await expect(page.getByRole('button', { name: '返回内容库', exact: true })).toHaveCSS(
    'color',
    'rgb(36, 42, 54)'
  )
  await page.mouse.move(400, 150)
  expect(
    await page
      .getByRole('button', { name: '暂停播放', exact: true })
      .evaluate((node) => getComputedStyle(node).backgroundColor)
  ).toBe('rgba(0, 0, 0, 0)')
  await screenshot(info.outputPath('player-plain-controls.png'))
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  if (process.platform === 'win32') {
    await expect.poll(controlSurface).toBe('rgb(238, 240, 244)')
    await expect.poll(windowBackground).toBe('#eef0f4')
  }
  await app.close()
  await launch()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  expect(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
        .getBackgroundColor()
        .toLowerCase()
    )
  ).toBe('#eef0f4')
})

test('uses themed dropdowns with keyboard selection, disabled options and bounded popovers at small sizes', async ({}, info) => {
  await prepareQueue(4)
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
      .setSize(800, 640)
  )
  const month = page.getByRole('combobox', { name: '月份筛选', exact: true })
  await month.focus()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('listbox', { name: '月份筛选', exact: true })).toBeVisible()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await expect(month).toHaveText('12 月')
  await chooseOption('月份筛选', '全部月份')
  await expect(page.locator('.list-caption')).toContainText('4 条内容')
  await month.click()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Escape')
  await expect(month).toHaveText('全部月份')
  await expect(month).toBeFocused()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('combobox', { name: '播放 / 暂停快捷键', exact: true }).click()
  const disabled = page.getByRole('option', { name: '←', exact: true })
  await expect(disabled).toHaveAttribute('aria-disabled', 'true')
  await disabled.click({ force: true })
  expect((await invoke('snapshot')).data.playbackPreferences.shortcuts.playPause).toBe('Space')
  await page.keyboard.press('Escape')
  await chooseOption('外观主题', '白天模式')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  const account = page.getByRole('combobox', { name: '当前账号', exact: true })
  for (const zoom of [1, 1.5]) {
    await app.evaluate(
      ({ BrowserWindow }, zoom) =>
        BrowserWindow.getAllWindows()
          .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
          .webContents.setZoomFactor(zoom),
      zoom
    )
    await account.click()
    const popup = page.getByRole('listbox', { name: '当前账号', exact: true })
    await expect(popup).toBeVisible()
    const bounds = await popup.evaluate((node) => {
      const box = node.getBoundingClientRect()
      return {
        top: box.top,
        bottom: box.bottom,
        left: box.left,
        right: box.right,
        width: innerWidth,
        height: innerHeight
      }
    })
    expect(bounds.top).toBeGreaterThanOrEqual(0)
    expect(bounds.left).toBeGreaterThanOrEqual(0)
    expect(bounds.right).toBeLessThanOrEqual(bounds.width)
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.height)
    await page.keyboard.press('Escape')
  }
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
      .webContents.setZoomFactor(1)
  )
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await month.click()
  await screenshot(info.outputPath('dropdown-light.png'))
  await page.getByRole('heading', { name: '喜欢', exact: true }).click()
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await expect(page.locator('select')).toHaveCount(0)
})

test('keeps the playlist clear of native window controls while resizing, maximizing, zooming and fullscreen', async ({}, info) => {
  test.setTimeout(testTimeout(75000))
  await prepareQueue(6)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  const windowId = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!.id
  )
  const check = async () => {
    const bounds = await page.evaluate(() => {
      const native = (navigator as any).windowControlsOverlay
      const panel = document.querySelector('.queue-panel')!.getBoundingClientRect()
      const close = document.querySelector('[aria-label="收起播放队列"]')!.getBoundingClientRect()
      // Windows may retain WCO geometry while HTML fullscreen hides its caption controls.
      const nativeBottom =
        !document.fullscreenElement && native?.visible ? native.getTitlebarAreaRect().bottom : 0
      return {
        top: panel.top,
        right: panel.right,
        bottom: panel.bottom,
        closeTop: close.top,
        nativeBottom,
        width: innerWidth,
        height: innerHeight
      }
    })
    expect(bounds.top).toBeGreaterThanOrEqual(bounds.nativeBottom + 6)
    expect(bounds.closeTop).toBeGreaterThan(bounds.nativeBottom)
    expect(bounds.right).toBeLessThanOrEqual(bounds.width)
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.height)
    await expect(page.getByRole('button', { name: '收起播放队列', exact: true })).toBeVisible()
  }
  try {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), windowId)
    for (const zoom of [1, 1.25, 1.5]) {
      await app.evaluate(
        ({ BrowserWindow }, { id, zoom }) => {
          const win = BrowserWindow.fromId(id)!
          win.setSize(800, 640)
          win.webContents.setZoomFactor(zoom)
        },
        { id: windowId, zoom }
      )
      await expect(check).toPass({ timeout: 3000 })
      if (zoom === 1) await screenshot(info.outputPath('playlist-window-safe.png'))
    }
    await app.evaluate(({ BrowserWindow }, id) => {
      const win = BrowserWindow.fromId(id)!
      win.webContents.setZoomFactor(1)
      win.maximize()
    }, windowId)
    await expect(check).toPass({ timeout: 3000 })
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), windowId)
    await page.getByRole('button', { name: '全屏', exact: true }).click()
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await check()
    expect(
      await page.locator('.queue-panel').evaluate((node) => node.getBoundingClientRect().top)
    ).toBeLessThan(20)
    await page.getByRole('button', { name: '下一条', exact: true }).click()
    await expect(page.getByRole('complementary', { name: '播放队列', exact: true })).toBeVisible()
    expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await page.getByRole('button', { name: '收起播放队列', exact: true }).click()
    await expect(page.locator('.queue-panel')).toHaveCount(0)
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.hide(), windowId)
  }
})

test('provides readable collection actions and resume banner, unified help links and direct account renaming', async ({}, info) => {
  const { accountId } = await prepareQueue(3)
  const collect = page.getByRole('group', { name: '喜欢采集操作' })
  const box = await collect.boundingBox()
  expect(box!.width).toBeGreaterThanOrEqual(160)
  expect(box!.height).toBeGreaterThanOrEqual(32)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  expect(
    Math.round(await page.locator('.resume-banner').evaluate((node) => node.getBoundingClientRect().height))
  ).toBeGreaterThanOrEqual(96)
  expect(
    await page.locator('.resume-banner').evaluate((node) => parseFloat(getComputedStyle(node).fontSize))
  ).toBeGreaterThanOrEqual(16)
  await expect(page.locator('.sidebar-bottom')).toHaveCount(0)
  await screenshot(info.outputPath('readable-library.png'))
  await page.getByRole('button', { name: '常见问题', exact: true }).click()
  await expect(page.getByRole('heading', { name: '常见问题', exact: true }).first()).toBeVisible()
  await page.getByText('需要一直登录吗？', { exact: true }).click()
  await expect(page.locator('details[open]')).toContainText('按需检查登录情况')
  await expect(page.locator('details[open]')).toContainText('需要登录时应用会提示')
  await page.getByRole('button', { name: '使用教程', exact: true }).click()
  await expect(page.getByRole('heading', { name: '开始使用 MyLike', exact: true })).toBeVisible()
  await app.evaluate(({ shell }) => {
    ;(globalThis as any).__projectUrls = []
    shell.openExternal = async (url) => {
      ;(globalThis as any).__projectUrls.push(url)
    }
  })
  await page.getByRole('button', { name: '项目地址', exact: true }).click()
  await expect
    .poll(() => app.evaluate(() => (globalThis as any).__projectUrls))
    .toEqual(['https://github.com/hqing8156-prog/douyin-favorite-MyLike'])
  await page.getByRole('button', { name: '修改账号名称', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '修改账号名称', exact: true })
  await dialog.getByRole('textbox', { name: '本地账号名称', exact: true }).fill('自定义名称')
  await dialog.getByRole('button', { name: '保存名称', exact: true }).click()
  await expect(page.getByRole('combobox', { name: '当前账号', exact: true })).toHaveText(
    '自定义名称(测试用户)'
  )
  expect((await invoke('snapshot')).data.accounts.find((a: any) => a.id === accountId)).toMatchObject({
    name: '自定义名称',
    nickname: '测试用户'
  })
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
})

test('synchronizes favorite folders through the page SDK, restores folder cursors after restart and plays only the chosen folder', async ({}, info) => {
  test.setTimeout(testTimeout(120000))
  const { accountId, ids } = await prepareQueue(3)
  await expect(page.locator('dialog.ai-classify-dialog')).toHaveCount(0)
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  const aiCard = page.getByRole('region', { name: 'AI 自动分类进度', exact: true })
  await expect(aiCard.getByRole('button')).toHaveText(['添加喜欢', '收藏分类'])
  await aiCard.getByRole('button', { name: '添加喜欢', exact: true }).click()
  const addLikesDialog = page.getByRole('dialog', { name: '添加喜欢到收藏夹', exact: true })
  await expect(addLikesDialog).toBeVisible()
  await expect(addLikesDialog.getByRole('button', { name: '添加到收藏夹', exact: true })).toBeVisible()
  await addLikesDialog.getByRole('button', { name: '取消', exact: true }).click()
  await aiCard.getByRole('button', { name: '收藏分类', exact: true }).click()
  const taskClassifyDialog = page.getByRole('dialog', { name: '收藏分类', exact: true })
  await expect(taskClassifyDialog).toBeVisible()
  await expect(taskClassifyDialog.getByRole('button', { name: '开始收藏分类', exact: true })).toBeVisible()
  const taskClassifyContent = taskClassifyDialog.locator('.confirm-dialog-scroll')
  await taskClassifyContent.evaluate((element) => {
    element.style.maxHeight = '100px'
    element.scrollTop = element.scrollHeight
  })
  await expect.poll(() => taskClassifyContent.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await expect(taskClassifyDialog.getByRole('button', { name: '取消', exact: true })).toBeVisible()
  const taskFooterBounds = await taskClassifyDialog.locator('.confirm-dialog-actions').boundingBox()
  const taskDialogBounds = await taskClassifyDialog.boundingBox()
  expect(taskFooterBounds).not.toBeNull()
  expect(taskDialogBounds).not.toBeNull()
  expect(taskFooterBounds!.y + taskFooterBounds!.height).toBeLessThanOrEqual(
    taskDialogBounds!.y + taskDialogBounds!.height
  )
  await taskClassifyDialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(page.locator('dialog.ai-classify-dialog')).toHaveCount(0)
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  const favoriteControls = page.getByRole('group', { name: '收藏采集操作', exact: true })
  await expect(favoriteControls).toBeVisible()
  await expect(favoriteControls.getByRole('button')).toHaveText(['更新顶部', '向下采集', '停止'])
  const favoriteFolderActions = page.getByRole('group', { name: '收藏夹云端操作', exact: true })
  await expect(favoriteFolderActions.getByRole('button')).toHaveText(['同步收藏夹', '管理本地收藏夹'])
  await expect(page.locator('.collection-blocked')).toHaveCount(0)
  await page.getByRole('button', { name: '管理本地收藏夹', exact: true }).click()
  const localFoldersDialog = page.getByRole('dialog', { name: '管理本地收藏夹', exact: true })
  await expect(localFoldersDialog).toBeVisible()
  await localFoldersDialog.getByRole('button', { name: '新建', exact: true }).click()
  await localFoldersDialog.getByRole('textbox', { name: '新本地收藏夹名称' }).fill('本地管理测试')
  await localFoldersDialog.getByRole('button', { name: '创建本地收藏夹', exact: true }).click()
  await expect(localFoldersDialog.getByText('本地管理测试', { exact: true })).toBeVisible()
  // Creating from the favorites page is local-first: the folder lives only on this
  // machine until it is written back, unlike a folder created from the video view.
  expect(
    (await invoke('favoriteFolders', { accountId })).data.find((entry: any) => entry.title === '本地管理测试')
  ).toMatchObject({ localOnly: true, managedLocally: true, localCount: 0, remoteId: null })
  await localFoldersDialog.getByRole('button', { name: '编辑 本地管理测试', exact: true }).click()
  await localFoldersDialog.getByRole('textbox', { name: '修改本地收藏夹名称' }).fill('本地管理改名')
  await localFoldersDialog.getByRole('button', { name: '保存名称', exact: true }).click()
  await expect(localFoldersDialog.getByText('本地管理改名', { exact: true })).toBeVisible()
  await localFoldersDialog.getByRole('button', { name: '删除 本地管理改名', exact: true }).click()
  await page
    .getByRole('dialog', { name: '删除本地收藏夹', exact: true })
    .getByRole('button', { name: '确认删除本地收藏夹', exact: true })
    .click()
  await expect(localFoldersDialog.getByText('还没有本地创建的收藏夹。', { exact: true })).toBeVisible()
  await localFoldersDialog.getByRole('button', { name: '关闭本地收藏夹管理', exact: true }).click()
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteHold = true
  })
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 30000 })
    .toMatchObject({
      stage: 'folder',
      folderId: '9007199254740993999',
      cursor: '9007199254740993977',
      status: 'running'
    })
  const initialCalls = await app.evaluate(() => (globalThis as any).__favoriteRequests)
  const allRead = initialCalls.find((call: any) => call.path.includes('/aweme/listcollection/'))
  expect(allRead).toMatchObject({
    method: 'POST',
    count: '20',
    version: '290100',
    csrf: 'DOWNGRADE',
    sdk: 'page-main-world'
  })
  expect(allRead.referrer).toBe(
    'https://www.douyin.com/user/self?from_tab_name=main&showTab=favorite_collection'
  )
  expect(initialCalls.every((call: any) => call.count === '20' && call.version === '290100')).toBe(true)
  expect((await invoke('collectionStart', { accountId, mode: 'update' })).error.code).toBe('BUSY')
  const task = (await invoke('snapshot')).data.favorites
  expect((await invoke('favoritesControl', { accountId, taskId: task.id, action: 'pause' })).ok).toBe(true)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteHold = false
    ;(globalThis as any).__releaseFavorite?.()
  })
  await app.close()
  await launch()
  await app.evaluate((_, ids) => {
    ;(globalThis as any).__mylikeQueueWorks = ids
    ;(globalThis as any).__mylikeGallery = true
  }, ids)
  await installPlatform(accountId)
  await installMedia()
  expect((await invoke('snapshot')).data.favorites).toMatchObject({
    stage: 'folder',
    cursor: '9007199254740993977',
    status: 'paused'
  })
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests?.length ?? 0)).toBe(0)
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 20000 })
    .toMatchObject({ status: 'completed', foldersDone: 2, foldersTotal: 2 })
  const calls = await app.evaluate(() => (globalThis as any).__favoriteRequests)
  expect(calls[0]).toMatchObject({
    cursor: '9007199254740993977',
    folderId: '9007199254740993999',
    sdk: 'page-main-world'
  })
  const storedFolders = (await invoke('favoriteFolders', { accountId })).data
  expect(storedFolders).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: '9007199254740993999', title: '旅行', localCount: 2 }),
      expect.objectContaining({ id: '8', title: '音乐', localCount: 1 })
    ])
  )
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRequests = []
  })
  const syncStartedAt = (await invoke('snapshot')).data.favorites?.updatedAt ?? 0
  await page.getByRole('button', { name: '同步收藏夹', exact: true }).click()
  await expect
    .poll(
      async () => {
        const next = (await invoke('snapshot')).data.favorites
        return !!next && next.updatedAt > syncStartedAt && next.status === 'completed'
      },
      { timeout: 30000 }
    )
    .toBe(true)
  const folderSyncCalls = await app.evaluate(() => (globalThis as any).__favoriteRequests)
  expect(folderSyncCalls.every((call: any) => !call.path.includes('/aweme/listcollection/'))).toBe(true)
  await page.getByRole('button', { name: 'AI 自动分类', exact: true }).click()
  const classifyDialog = page.getByRole('dialog', { name: '收藏分类', exact: true })
  await expect(classifyDialog).toBeVisible()
  await expect(classifyDialog.getByRole('button', { name: '开始收藏分类', exact: true })).toBeVisible()
  await classifyDialog.getByRole('checkbox').first().check()
  await classifyDialog.getByRole('button', { name: '开始收藏分类', exact: true }).click()
  await expect(page.locator('dialog.ai-classify-dialog')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '连接与任务', exact: true })).toBeVisible()
  const taskProgress = page.getByRole('region', { name: 'AI 自动分类进度', exact: true })
  await expect(taskProgress).toContainText('失败')
  await expect(taskProgress).toContainText('读取设置失败')
  await expect(taskProgress).toContainText('请先在设置中填写 DeepSeek API Key')
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  expect(
    (await invoke('query', { accountId, source: 'favorites', folderId: '9007199254740993999' })).data.items
      .map((work: any) => work.id)
      .sort()
  ).toEqual([workId, String(BigInt(workId) + 10n)].sort())
  expect(
    (await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.items.map(
      (work: any) => work.id
    )
  ).toEqual([String(BigInt(workId) + 11n)])
  await expect(page.locator('.list-caption')).toContainText('3 条内容')
  await chooseOption('收藏夹筛选', '旅行 · 2')
  await expect(page.locator('.list-caption')).toContainText('2 条内容')
  await screenshot(info.outputPath('favorite-folder.png'))
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  expect((await invoke('snapshot')).data.playback).toMatchObject({ source: 'favorites', total: 2 })
  await expect(page.getByRole('button', { name: '取消当前点赞', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await chooseOption('收藏夹筛选', '音乐 · 1')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('3 条内容')
  expect((await invoke('libraryOverview', { accountId })).data.total).toBe(5)
})

test('pauses favorite sync on rate limits without changing likes or blindly retrying', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = true
  })
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites)
    .toMatchObject({ status: 'paused', errorCode: 'RATE_LIMITED', cursor: '0', pages: 0 })
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests.length)).toBe(1)
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(0)
})

test('persists general and playback settings, restores a visible window, and provides simplified storage and redacted diagnostics', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  await addAccount()
  await app.evaluate(({ clipboard, shell }) => {
    ;(globalThis as any).__copied = []
    ;(globalThis as any).__external = []
    clipboard.writeText = async (value: string) => {
      ;(globalThis as any).__copied.push(value)
    }
    shell.openExternal = async (url: string) => {
      ;(globalThis as any).__external.push(url)
    }
  })
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('textbox', { name: '搜索设置' }).fill('不存在的设置')
  await expect(page.getByText('没有找到相关设置', { exact: true })).toBeVisible()
  await page.getByRole('textbox', { name: '搜索设置' }).fill('缩放')
  await expect(page.getByRole('heading', { name: '通用', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '播放偏好', exact: true })).toBeHidden()
  await page.getByRole('button', { name: '清空设置搜索' }).click()
  await chooseOption('启动时打开', '仪表盘')
  await chooseOption('界面缩放', '110%')
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getZoomFactor())
    )
    .toBeCloseTo(1.1)
  await chooseOption('界面动画', '减少动画')
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduce')
  const cloudWriteToggle = page.getByRole('checkbox', {
    name: '允许同步本地收藏夹到抖音',
    exact: true
  })
  await expect(cloudWriteToggle).not.toBeChecked()
  await cloudWriteToggle.click()
  await expect(cloudWriteToggle).toBeChecked()
  await expect
    .poll(async () => (await invoke('snapshot')).data.appPreferences.syncFavoritesToCloud)
    .toBe(true)
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.getByRole('button', { name: /写回云端/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /写回云端/ })).toBeEnabled()
  await page.getByRole('button', { name: /写回云端/ }).click()
  await expect(page.getByRole('dialog', { name: '选择写回范围' })).toBeVisible()
  await page.getByRole('button', { name: '关闭写回范围' }).click()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('checkbox', { name: '允许同步本地收藏夹到抖音', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.appPreferences.syncFavoritesToCloud)
    .toBe(false)
  const geometry = await page.evaluate(() => {
    const root = document.querySelector('.settings-scroll')!
    return {
      width: root.clientWidth,
      scroll: root.scrollWidth,
      contentRight: document.querySelector('.settings-content')!.getBoundingClientRect().right,
      viewport: innerWidth
    }
  })
  expect(geometry.scroll).toBeLessThanOrEqual(geometry.width + 1)
  expect(geometry.contentRight).toBeLessThanOrEqual(geometry.viewport + 1)
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win.setBounds({ width: 800, height: 640 })
    win.webContents.setZoomFactor(1.5)
  })
  await expect
    .poll(() => page.locator('.settings-scroll').evaluate((node) => node.scrollWidth - node.clientWidth))
    .toBeLessThanOrEqual(1)
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win.setBounds({ width: 1320, height: 880 })
    win.webContents.setZoomFactor(1.1)
  })
  await page.getByLabel('进入作品自动播放', { exact: true }).uncheck()
  await page.getByLabel('滚轮切换作品', { exact: true }).uncheck()
  await page.getByLabel('失焦时暂停', { exact: true }).check()
  await chooseOption('快进后退步长', '30 秒')
  await page.getByRole('button', { name: '备份与维护', exact: true }).click()
  await expect(page.getByRole('heading', { name: '数据与备份', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '立即备份数据库', exact: true })).toBeVisible()
  for (const name of ['检查数据库完整性', '清理页面缓存'])
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  await expect(page.getByText('当前页面缓存', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '导入元数据', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '导出全部本地内容', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '打开备份目录', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '刷新占用', exact: true }).click()
  await page.getByRole('button', { name: '关于', exact: true }).click()
  await page.getByRole('button', { name: '复制诊断信息', exact: true }).click()
  const diagnostics = JSON.parse(await app.evaluate(() => (globalThis as any).__copied.at(-1)))
  expect(diagnostics).toMatchObject({ application: 'MyLike', version })
  expect(JSON.stringify(diagnostics)).not.toMatch(/Cookie|remoteId|测试账号|mylike\.sqlite|https:\/\//i)
  await page.getByRole('button', { name: '查看发布记录', exact: true }).click()
  expect(await app.evaluate(() => (globalThis as any).__external)).toEqual([
    'https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases'
  ])
  await chooseOption('播放 / 暂停快捷键', 'K')
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.shortcuts.playPause)
    .toBe('KeyK')
  await page.getByTitle('恢复默认快捷键', { exact: true }).click()
  await page
    .getByRole('dialog', { name: '恢复默认快捷键', exact: true })
    .getByRole('button', { name: '恢复默认', exact: true })
    .click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.shortcuts.playPause)
    .toBe('Space')
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '通用', exact: true })
    .click()
  await screenshot(info.outputPath('settings-general.png'))
  const workArea = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
  const width = Math.min(800, workArea.width)
  const height = Math.min(780, Math.max(640, workArea.height - 100))
  await app.evaluate(({ BrowserWindow }, bounds) => BrowserWindow.getAllWindows()[0]!.setBounds(bounds), {
    x: workArea.x + Math.floor(Math.max(0, workArea.width - width) / 2),
    y: workArea.y + Math.floor(Math.max(0, workArea.height - height) / 2),
    width,
    height
  })
  const bounds = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.getNormalBounds()
  )
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.seekStep).toBe(30)
  await app.close()
  await launch('仪表盘')
  expect((await invoke('snapshot')).data).toMatchObject({
    appPreferences: { startupPage: 'dashboard', zoom: 1.1, motion: 'reduce' },
    playbackPreferences: { autoplay: false, wheelNavigation: false, pauseOnBlur: true, seekStep: 30 }
  })
  const restored = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.getNormalBounds()
  )
  console.info('Window restore geometry:', JSON.stringify({ workArea, saved: bounds, restored }))
  expect(restored.x).toBe(bounds.x)
  expect(restored.y).toBe(bounds.y)
  // Windows rounds non-client borders at fractional display scales.
  expect(Math.abs(restored.width - bounds.width)).toBeLessThanOrEqual(8)
  expect(Math.abs(restored.height - bounds.height)).toBeLessThanOrEqual(8)
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
})

test('selects and selects all favorite folders in the cloud writeback dialog', async () => {
  const { accountId } = await prepareQueue(1)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('checkbox', { name: '允许同步本地收藏夹到抖音', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.appPreferences.syncFavoritesToCloud)
    .toBe(true)
  await invoke('favoriteFolderCreateLocal', {
    accountId,
    title: '待写回的本地夹',
    private: true
  })
  await page.getByRole('button', { name: '收藏', exact: true }).click()

  const writeback = page.getByRole('button', { name: /写回云端/ })
  await expect(writeback).toBeEnabled()
  await writeback.click()
  const dialog = page.getByRole('dialog', { name: '选择写回范围' })
  await expect(dialog).toBeVisible()
  const defaultFavorite = dialog.getByRole('checkbox', { name: '写回默认收藏列表' })
  const localFolder = dialog.getByRole('checkbox', { name: '写回收藏夹 待写回的本地夹' })
  await expect(defaultFavorite).not.toBeChecked()
  await expect(localFolder).not.toBeChecked()

  await dialog.getByRole('button', { name: '全选', exact: true }).click()
  await expect(defaultFavorite).toBeChecked()
  await expect(localFolder).toBeChecked()
  await dialog.getByRole('button', { name: '全不选', exact: true }).click()
  await expect(defaultFavorite).not.toBeChecked()
  await expect(localFolder).not.toBeChecked()
  await expect(dialog.getByRole('button', { name: /写回所选范围/ })).toBeDisabled()
  await dialog.getByRole('button', { name: '全选', exact: true }).click()
  await expect(dialog.getByRole('button', { name: /写回所选范围（2）/ })).toBeEnabled()
  await dialog.getByRole('button', { name: /写回所选范围（2）/ }).click()
  await expect(dialog).toBeHidden()
})

test('shows a read-only per-folder diff in the writeback dialog without changing the selection', async ({}, info) => {
  const { accountId } = await prepareQueue(1)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
  })
  await invoke('favoriteFolderCreateLocal', {
    accountId,
    title: '差异本地夹',
    private: false
  })
  await invoke('favoriteFolderCreateLocal', {
    accountId,
    title: '差异本地夹B',
    private: false
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.getByRole('button', { name: '收藏当前作品', exact: true }).click()
  const favorite = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await favorite.getByRole('checkbox', { name: '差异本地夹', exact: true }).check()
  await favorite.getByRole('button', { name: '保存', exact: true }).click()
  await expect(favorite).toHaveCount(0)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await invoke('appPreferences', { preferences: { syncFavoritesToCloud: true } })
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: /写回云端/ }).click()
  const dialog = page.getByRole('dialog', { name: '选择写回范围' })
  const checkbox = dialog.getByRole('checkbox', { name: '写回收藏夹 差异本地夹', exact: true })
  await expect(checkbox).not.toBeChecked()
  const trigger = dialog.getByRole('button', { name: '查看 差异本地夹 的差异', exact: true })
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await trigger.click()
  const panel = dialog.getByRole('region', { name: '差异本地夹 差异' })
  await expect(panel).toContainText('该收藏夹尚未创建到云端')
  await expect(panel).toContainText('写入 1 条作品')
  await expect(panel.locator('.favorite-diff-card')).toHaveCount(1)
  await expect(checkbox).not.toBeChecked()
  // The diff panel must sit below the whole row, not push the next card out of it.
  const firstBox = await dialog
    .getByRole('checkbox', { name: '写回收藏夹 差异本地夹', exact: true })
    .boundingBox()
  const secondBox = await dialog
    .getByRole('checkbox', { name: '写回收藏夹 差异本地夹B', exact: true })
    .boundingBox()
  const panelBox = await panel.boundingBox()
  expect(firstBox && secondBox && panelBox).toBeTruthy()
  expect(Math.abs(firstBox!.y - secondBox!.y)).toBeLessThan(4)
  expect(panelBox!.y).toBeGreaterThan(firstBox!.y)
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites ?? [])).toEqual([])
  await screenshot(info.outputPath('writeback-folder-diff.png'))
  await dialog.getByRole('button', { name: '收起 差异本地夹 的差异', exact: true }).click()
  await expect(panel).toHaveCount(0)
})

test('shows both sides of a cloud folder diff in the writeback dialog', async ({}, info) => {
  await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
  })
  await invoke('appPreferences', { preferences: { syncFavoritesToCloud: true } })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.getByRole('button', { name: '收藏当前作品', exact: true }).click()
  const favorite = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await favorite.getByRole('checkbox', { name: '音乐', exact: true }).check()
  await favorite.getByRole('button', { name: '保存', exact: true }).click()
  await expect(favorite).toHaveCount(0)
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await readyVideo(1)
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await invoke('appPreferences', { preferences: { syncFavoritesToCloud: false } })
  await page.getByRole('button', { name: '收藏当前作品', exact: true }).click()
  await favorite.getByRole('checkbox', { name: '音乐', exact: true }).check()
  await favorite.getByRole('button', { name: '保存', exact: true }).click()
  await expect(favorite).toHaveCount(0)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await invoke('appPreferences', { preferences: { syncFavoritesToCloud: true } })
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: /写回云端/ }).click()
  const dialog = page.getByRole('dialog', { name: '选择写回范围' })
  await dialog.getByRole('button', { name: '查看 音乐 的差异', exact: true }).click()
  const panel = dialog.getByRole('region', { name: '音乐 差异' })
  await expect(panel).toContainText('云端列表已完整核对')
  await expect(panel.getByRole('tab', { name: '本地有、云端无 2', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await expect(panel.locator('.favorite-diff-card')).toHaveCount(2)
  await panel.getByRole('tab', { name: '云端有、本地无 1', exact: true }).click()
  await expect(panel.locator('.favorite-diff-card')).toHaveCount(1)
  await expect(panel).toContainText('写回不会删除')
  await screenshot(info.outputPath('writeback-cloud-folder-diff.png'))
  const writes = await app.evaluate(() =>
    (globalThis as any).__favoriteWrites.map((write: any) => write.operation)
  )
  expect(writes).toEqual(['favoriteAdd', 'favoriteFolderAdd'])
})

test('caches missing work thumbnails from settings', async () => {
  const { accountId, ids } = await prepareQueue(1, true)
  const coverUrl = 'https://fixture.douyinpic.com/1.svg'
  await app.evaluate(
    ({ app }, { id, url }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite'),
        { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      db.prepare("UPDATE works SET coverUrl=?, mediaType='gallery', isLive=1 WHERE id=?").run(url, id)
      db.close()
    },
    { id: ids[0]!, url: coverUrl }
  )
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '备份与维护', exact: true }).click()
  const maintenance = page.locator('#settings-maintenance')
  await expect(
    maintenance.getByRole('button', { name: '用记事本打开封面获取日志', exact: true })
  ).toBeVisible()
  await maintenance.getByRole('button', { name: '获取缺失封面', exact: true }).click()
  await expect(maintenance.getByRole('status')).toContainText('没有尚未补齐封面的成功采集作品。')
  const library = await invoke('query', { accountId, source: 'all' })
  expect(library.data.items.find((work: { id: string }) => work.id === ids[0])?.coverUrl).toBe(coverUrl)
  await expect.poll(() => coverCached(coverUrl)).toBe(true)
})

test('caches gallery and live thumbnails without replacing their stored address', async () => {
  const { accountId, ids } = await prepareQueue(1, true)
  const coverUrl = 'https://fixture.douyinpic.com/stale.svg'
  await app.evaluate(
    ({ app }, { id, url }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite'),
        { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      db.prepare("UPDATE works SET coverUrl=?, mediaType='gallery', isLive=1 WHERE id=?").run(url, id)
      db.close()
    },
    { id: ids[0]!, url: coverUrl }
  )
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '备份与维护', exact: true }).click()
  const maintenance = page.locator('#settings-maintenance')
  await maintenance.getByRole('button', { name: '获取缺失封面', exact: true }).click()
  await expect(maintenance.getByRole('status')).toContainText('没有尚未补齐封面的成功采集作品。')
  const library = await invoke('query', { accountId, source: 'all' })
  expect(library.data.items.find((work: { id: string }) => work.id === ids[0])?.coverUrl).toBe(coverUrl)
  await expect.poll(() => coverCached(coverUrl)).toBe(true)
})

test('falls back to the detail cover when the stored address has expired', async () => {
  const { accountId, ids } = await prepareQueue(1, true)
  const expiredUrl = 'https://fixture.douyinpic.com/expired.svg?x-expires=1'
  const detailCover = 'https://fixture.douyinpic.com/1.svg'
  await app.evaluate(
    ({ app }, { id, url }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite'),
        { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      db.prepare("UPDATE works SET coverUrl=?, mediaType='gallery', isLive=1 WHERE id=?").run(url, id)
      db.close()
    },
    { id: ids[0]!, url: expiredUrl }
  )
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '备份与维护', exact: true }).click()
  const maintenance = page.locator('#settings-maintenance')
  await maintenance.getByRole('button', { name: '获取缺失封面', exact: true }).click()
  await expect(maintenance.getByRole('status')).toContainText('没有尚未补齐封面的成功采集作品。')
  const library = await invoke('query', { accountId, source: 'all' })
  expect(library.data.items.find((work: { id: string }) => work.id === ids[0])?.coverUrl).toBe(detailCover)
  await expect.poll(() => coverCached(detailCover)).toBe(true)
})

test('stops thumbnail fetching after the in-flight work finishes and keeps the resume point', async () => {
  const { accountId, ids } = await prepareQueue(2, true)
  const covers = ids.map((id) => `https://fixture.douyinpic.com/cover-${id}.svg`)
  await app.evaluate(
    ({ app }, { ids, covers }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite'),
        { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      const update = db.prepare("UPDATE works SET coverUrl=?, mediaType='gallery', isLive=1 WHERE id=?")
      update.run(covers[0]!, ids[0]!)
      update.run(covers[1]!, ids[1]!)
      db.close()
      // Works are processed newest first, so hold the first download.
      ;(globalThis as any).__mylikeHoldMediaOnce = covers[1]
    },
    { ids, covers }
  )
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '备份与维护', exact: true }).click()
  const maintenance = page.locator('#settings-maintenance')
  await maintenance.getByRole('button', { name: '获取缺失封面', exact: true }).click()
  await expect.poll(() => app.evaluate(() => typeof (globalThis as any).__releaseHeldMedia)).toBe('function')
  await maintenance.getByRole('button', { name: '停止获取', exact: true }).click()
  await app.evaluate(() => {
    ;(globalThis as any).__releaseHeldMedia?.()
  })

  await expect
    .poll(async () => (await invoke('snapshot')).data.coverRefresh)
    .toMatchObject({
      current: 1,
      status: 'paused',
      pauseReason: 'manual'
    })
  await expect(maintenance.getByRole('status')).toContainText('已手动停止')
  await expect(maintenance.getByRole('button', { name: '继续获取缺失封面', exact: true })).toBeEnabled()

  await app.close()
  await launch()
  await app.evaluate((_, ids) => {
    ;(globalThis as any).__mylikeQueueWorks = ids
    ;(globalThis as any).__mylikeGallery = true
  }, ids)
  await installPlatform(accountId)
  await installMedia(true)
  expect((await invoke('snapshot')).data.coverRefresh).toMatchObject({
    current: 1,
    total: 2,
    updated: 1,
    status: 'paused',
    pauseReason: 'manual'
  })
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '备份与维护', exact: true }).click()
  await page
    .locator('#settings-maintenance')
    .getByRole('button', { name: '继续获取缺失封面', exact: true })
    .click()
  await expect(page.locator('#settings-maintenance').getByRole('status')).toContainText(
    '没有尚未补齐封面的成功采集作品。'
  )
  const resumedCovers = await app.evaluate(() => ((globalThis as any).__mediaRequests ?? []) as string[])
  expect(resumedCovers.some((url) => url.includes(ids[0]!))).toBe(true)
  expect(resumedCovers.some((url) => url.includes(ids[1]!))).toBe(false)
  const coverLog = await app.evaluate(({ app }) => {
    const { readFileSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs'),
      { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
    return readFileSync(join(app.getPath('userData'), 'logs', 'cover-refresh.log'), 'utf8')
  })
  expect(coverLog).toContain('刷新断点：上次进度 1/2')
})

test('allows playback while the missing-thumbnail task is running', async () => {
  const { accountId, ids } = await prepareQueue(1, true)
  const coverUrl = 'https://fixture.douyinpic.com/cover-running.svg'
  await app.evaluate(
    ({ app }, { id, url }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite'),
        { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      db.prepare('UPDATE works SET coverUrl=?, isLive=1 WHERE id=?').run(url, id)
      db.close()
      ;(globalThis as any).__mylikeHoldMediaOnce = url
    },
    { id: ids[0]!, url: coverUrl }
  )

  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '备份与维护', exact: true }).click()
  const maintenance = page.locator('#settings-maintenance')
  await maintenance.getByRole('button', { name: '获取缺失封面', exact: true }).click()
  await expect.poll(() => app.evaluate(() => typeof (globalThis as any).__releaseHeldMedia)).toBe('function')
  expect((await invoke('snapshot')).data.coverRefresh).toMatchObject({ status: 'running' })

  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await expect(page.getByRole('button', { name: '返回内容库', exact: true })).toBeVisible()
  await app.evaluate(() => {
    ;(globalThis as any).__releaseHeldMedia?.()
  })
  await readyVideo()
  await expect.poll(async () => (await invoke('snapshot')).data.coverRefresh).toBeNull()
  expect((await invoke('snapshot')).data.playback.work.id).toBe(ids[0])
  expect((await invoke('snapshot')).data.activeAccountId).toBe(accountId)
})

test('loads library live-gallery covers through cache and follows a custom path', async () => {
  const { ids } = await prepareQueue(1, true)
  const cardCoverUrl = 'https://fixture.douyinpic.com/1.svg'
  await app.evaluate(
    ({ app }, { id, url }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite'),
        { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      db.prepare("UPDATE works SET coverUrl=?, mediaType='gallery', isLive=1 WHERE id=?").run(url, id)
      db.close()
    },
    { id: ids[0]!, url: cardCoverUrl }
  )
  await page.reload()
  await expect(page.locator('.type-badge').first()).toContainText('实况')
  const cardCover = page.locator('.work-card .cover img').first()
  await expect(cardCover).toHaveAttribute('src', /^mylike:\/\/cover\//)
  await expect
    .poll(() => cardCover.evaluate((image) => (image as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0)
  await page.locator('.work-card').first().click()
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.locator('.work-card .cover img').first()).toBeVisible()

  const loadCover = (url: string) =>
    page.evaluate(
      (source) =>
        new Promise<boolean>((resolve) => {
          const image = new Image()
          image.onload = () => resolve(true)
          image.onerror = () => resolve(false)
          image.src = source
        }),
      `mylike://cover/?url=${encodeURIComponent(url)}`
    )
  const cachedFiles = (directory: string) =>
    existsSync(directory)
      ? readdirSync(directory).filter((name) =>
          ['.jpg', '.png', '.gif', '.webp', '.avif', '.svg', '.img'].some((extension) =>
            name.endsWith(extension)
          )
        ).length
      : 0
  const defaultDirectory = join(profile, 'covers')
  expect(await loadCover(cardCoverUrl)).toBe(true)
  await expect.poll(() => cachedFiles(defaultDirectory)).toBe(1)

  const customDirectory = join(profile, 'custom-covers')
  await invoke('appPreferences', { preferences: { coverCachePath: customDirectory } })
  // Changing the path moves existing covers instead of orphaning them.
  await expect.poll(() => cachedFiles(customDirectory)).toBe(1)
  await expect.poll(() => cachedFiles(defaultDirectory)).toBe(0)
  expect(await loadCover('https://fixture.douyinpic.com/cover-two.svg')).toBe(true)
  await expect.poll(() => cachedFiles(customDirectory)).toBe(2)
})

test('keeps the cached cover on stage when a work can no longer be read', async () => {
  const { ids } = await prepareQueue(1)
  const coverUrl = 'https://fixture.douyinpic.com/1.svg'
  await app.evaluate(
    ({ app }, { id, url }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite'),
        { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      db.prepare('UPDATE works SET coverUrl=? WHERE id=?').run(url, id)
      db.close()
    },
    { id: ids[0]!, url: coverUrl }
  )
  await page.reload()
  // Warm the disk cache the same way the library card does.
  await expect
    .poll(() =>
      page.evaluate(
        (source) =>
          new Promise<boolean>((resolve) => {
            const image = new Image()
            image.onload = () => resolve(true)
            image.onerror = () => resolve(false)
            image.src = source
          }),
        `mylike://cover/?url=${encodeURIComponent(coverUrl)}`
      )
    )
    .toBe(true)
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__favoriteUnavailableDetail = id
  }, ids[0]!)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  const player = page.getByRole('region', { name: '播放器' })
  await expect(player).toContainText('暂时无法播放')
  await expect(page.locator('.media-caption .caption-notice')).toBeVisible()
  const cover = page.locator('.unavailable-cover')
  await expect(cover).toHaveAttribute('src', /^mylike:\/\/cover\/\?url=/)
  await expect
    .poll(() => cover.evaluate((image) => (image as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0)
  // Author and caption stay visible under the cached cover.
  const caption = page.locator('.media-caption')
  await expect(caption).toContainText('测试作者')
  await expect(caption).toContainText('队列作品 1')
})

test('shows the stored author and caption when an unreadable work has no cover', async () => {
  const { ids } = await prepareQueue(1)
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__favoriteUnavailableDetail = id
  }, ids[0]!)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  const player = page.getByRole('region', { name: '播放器' })
  await expect(player).toContainText('暂时无法播放')
  await expect(page.locator('.unavailable-cover')).toHaveCount(0)
  const caption = page.locator('.media-caption')
  await expect(caption).toContainText('测试作者')
  await expect(caption).toContainText('队列作品 1')
})

test('switches to the next video with ArrowDown while the seek bar has focus', async () => {
  await prepareQueue(2)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo(0)
  await seekVideo({ fromEnd: 0.2 })
  await page.getByRole('slider', { name: '视频进度', exact: true }).focus()

  await page.keyboard.press('ArrowDown')

  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(1)
  await readyVideo(1)
})

test('uses focused player shortcuts and keeps inputs and unlike confirmation protected', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  await prepareQueue(3)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: {
      ...preferences,
      shortcuts: { ...preferences.shortcuts, rateCycle: 'KeyV', original: 'KeyC' }
    }
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  for (const name of ['复制作品链接', '播放器快捷键帮助', '展开左栏'])
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  await page.keyboard.press('q')
  await expect(page.getByRole('complementary', { name: '播放队列' })).toBeVisible()
  await page.keyboard.press('q')
  await expect(page.getByRole('complementary', { name: '播放队列' })).toBeHidden()
  await page.keyboard.press('n')
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.volume).toBe(0)
  expect((await invoke('snapshot')).data.playback.index).toBe(0)
  await page.keyboard.press('n')
  await page.keyboard.press('v')
  await expect(page.getByRole('button', { name: '倍速', exact: true })).toHaveText('1.25x')
  for (let i = 0; i < 4; i++) await page.keyboard.press('v')
  await expect(page.getByRole('button', { name: '倍速', exact: true })).toHaveText('0.75x')
  await page.keyboard.press('BracketLeft')
  await expect(page.getByRole('button', { name: '倍速', exact: true })).toHaveText('0.65x')
  await page.keyboard.press('BracketRight')
  await expect(page.getByRole('button', { name: '倍速', exact: true })).toHaveText('0.75x')
  await page.keyboard.press('Backslash')
  await expect(page.getByRole('button', { name: '倍速', exact: true })).toHaveText('倍速')
  await page.keyboard.press('Backslash')
  await expect(page.getByRole('button', { name: '倍速', exact: true })).toHaveText('0.75x')
  await page.evaluate(() => {
    for (let i = 0; i < 3; i++)
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'BracketLeft', repeat: true, bubbles: true }))
  })
  await expect(page.getByRole('button', { name: '倍速', exact: true })).toHaveText('0.5x')
  await page.keyboard.press('a')
  await expect(page.locator('.continuous-control input')).not.toBeChecked()
  await page.keyboard.press('ArrowDown')
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(1)
  await readyVideo(1)
  await page.keyboard.press('PageDown')
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(2)
  await readyVideo(2)
  await page.keyboard.press('PageUp')
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(1)
  await readyVideo(1)
  await page.keyboard.press('ArrowUp')
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(0)
  await readyVideo(0)
  const playControl = (await page.getByRole('button', { name: '开始播放', exact: true }).count())
    ? '开始播放'
    : '暂停播放'
  await page.keyboard.press('c')
  const shortcutComments = page.getByRole('complementary', { name: '作品评论', exact: true })
  await expect(shortcutComments).toBeVisible()
  await page.keyboard.press('c')
  await expect(shortcutComments).toBeHidden()
  await expect(page.getByRole('button', { name: playControl, exact: true })).toBeVisible()
  for (const key of ['b', 'y', 't', 'u']) await page.keyboard.press(key)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect
    .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
    .toBeLessThan(1)
  await page.getByRole('slider', { name: '音量', exact: true }).focus()
  await page.keyboard.press('q')
  await expect(page.getByRole('complementary', { name: '播放队列' })).toBeHidden()
  await page.locator('.player-time').click()
  await page.keyboard.press('z')
  await expect(page.getByRole('dialog', { name: '取消抖音点赞', exact: true })).toBeVisible()
  expect((await invoke('snapshot')).data.unlike).toBeNull()
  await page.keyboard.press('ArrowDown')
  expect((await invoke('snapshot')).data.playback.index).toBe(0)
  await page.getByRole('button', { name: '取消', exact: true }).click()
  expect((await invoke('snapshot')).data.unlike).toBeNull()
  await page.keyboard.press('f')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
  await screenshot(info.outputPath('player-simplified.png'))
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByLabel('失焦时暂停', { exact: true }).check()
  await page.getByRole('button', { name: '快捷键', exact: true }).click()
  await expect(page.locator('#settings-shortcuts [role=combobox]')).toHaveCount(18)
  await screenshot(info.outputPath('settings-shortcuts.png'))
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await page.getByRole('button', { name: '继续回看', exact: true }).click()
  await readyVideo()
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect(page.getByRole('button', { name: '开始播放', exact: true })).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByRole('button', { name: '开始播放', exact: true })).toBeVisible()
})

test('uses gallery shortcuts to pin and resume slides while disabling wheel navigation and autoplay when configured', async () => {
  await prepareQueue(2, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: { ...preferences, autoplay: false, wheelNavigation: false }
  })
  await expect
    .poll(async () => page.evaluate(() => window.mylike.invoke('snapshot', {})))
    .toMatchObject({ ok: true, data: { playbackPreferences: { autoplay: false } } })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await expect(page.getByRole('button', { name: '继续播放媒体', exact: true })).toBeVisible()
  await expect(page.locator('.gallery-status')).toContainText('1 / 2')
  // 轮播选项在图集中常驻，自动轮播时保持勾选。
  await expect(page.getByRole('checkbox', { name: '轮播', exact: true })).toBeChecked()
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.gallery-status')).toContainText('2 / 2')
  // 手动翻图取消勾选并停留，重新勾选恢复自动轮播。
  await expect(page.getByRole('checkbox', { name: '轮播', exact: true })).not.toBeChecked()
  await page.getByRole('checkbox', { name: '轮播', exact: true }).click()
  await expect(page.getByRole('checkbox', { name: '轮播', exact: true })).toBeChecked()
  await page.locator('.stage img.gallery-image').click()
  await expect(page.getByRole('button', { name: '继续播放媒体', exact: true })).toBeVisible()
  await page.keyboard.press('ArrowLeft')
  await expect(page.locator('.gallery-status')).toContainText('1 / 2')
  await page.locator('.stage').hover({ position: { x: 100, y: 100 } })
  await page.mouse.wheel(0, 300)
  expect((await invoke('snapshot')).data.playback.index).toBe(0)
})

test('selects gallery slides by dragging across the progress bar', async () => {
  await prepareQueue(2, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: { ...preferences, autoplay: false }
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await expect(page.getByRole('button', { name: '继续播放媒体', exact: true })).toBeVisible()

  const bounds = await page.locator('.gallery-progress').boundingBox()
  expect(bounds).not.toBeNull()
  const y = bounds!.y + bounds!.height / 2
  // The whole 20px band clicks, not just the 2px line drawn inside it.
  await page.mouse.click(bounds!.x + bounds!.width * 0.75, bounds!.y + 3)
  await expect(page.locator('.gallery-status')).toContainText('2 / 2')
  await page.mouse.click(bounds!.x + bounds!.width * 0.25, bounds!.y + bounds!.height - 3)
  await expect(page.locator('.gallery-status')).toContainText('1 / 2')
  await page.mouse.move(bounds!.x + 2, y)
  await page.mouse.down()
  await page.mouse.move(bounds!.x + bounds!.width - 2, y, { steps: 5 })
  await page.mouse.up()

  await expect(page.locator('.gallery-status')).toContainText('2 / 2')
  await expect(page.getByRole('checkbox', { name: '轮播', exact: true })).not.toBeChecked()
})

test('replays a live slide when its own progress segment is clicked', async () => {
  await prepareQueue(2, true)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  // Let the live clip get well past the start so a rewind is unambiguous.
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeGreaterThan(1.5)
  const bounds = (await page.locator('.gallery-progress').boundingBox())!
  await page.mouse.click(bounds.x + 4, bounds.y + bounds.height / 2)
  await expect(page.locator('.gallery-status')).toContainText('1 / 2')
  // Selecting the active slide changes nothing to remount, so the clip has to
  // be rewound in place; the still photo must not stay on stage.
  await expect
    .poll(() =>
      page.locator('video').evaluate((node) => {
        const video = node as HTMLVideoElement
        return !video.paused && !video.ended && video.currentTime < 1.2
      })
    )
    .toBe(true)
  await expect(page.locator('video')).not.toHaveClass('live-resting')
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0.6)
})

test('seeks the live clip to the clicked position inside its progress segment', async () => {
  await prepareQueue(2, true)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  const segment = page.locator('.gallery-progress-segment').first()
  const bounds = (await segment.boundingBox())!
  const y = bounds.y + bounds.height / 2
  const videoState = () =>
    page.locator('video').evaluate((node) => {
      const video = node as HTMLVideoElement
      return { time: video.currentTime, duration: video.duration, paused: video.paused }
    })
  const nearFraction = async (fraction: number, paused: boolean) => {
    const state = await videoState()
    return state.paused === paused && Math.abs(state.time - state.duration * fraction) < (paused ? 0.25 : 1)
  }
  // Clicking 60% into the live segment jumps the clip there while paused.
  await page.mouse.click(bounds.x + bounds.width * 0.6, y)
  await expect.poll(() => nearFraction(0.6, true)).toBe(true)
  await expect(page.locator('video')).not.toHaveClass('live-resting')
  await expect(page.locator('.gallery-status')).toContainText('1 / 2')
  // Dragging inside the live segment scrubs it instead of changing slides.
  await page.mouse.move(bounds.x + bounds.width * 0.2, y)
  await page.mouse.down()
  await page.mouse.move(bounds.x + bounds.width * 0.8, y, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => nearFraction(0.8, true)).toBe(true)
  await expect(page.locator('.gallery-status')).toContainText('1 / 2')
  // Playing from 25%: the clip resumes from the clicked point and keeps playing.
  await page.mouse.click(bounds.x + bounds.width * 0.25, y)
  await expect.poll(() => nearFraction(0.25, true)).toBe(true)
  await page.getByRole('button', { name: '开始播放', exact: true }).click()
  await expect
    .poll(async () => {
      const state = await videoState()
      return !state.paused && state.time > state.duration * 0.25 + 0.2
    })
    .toBe(true)
  // A click while playing also jumps without freezing on the still photo.
  await page.mouse.click(bounds.x + bounds.width * 0.5, y)
  await expect.poll(() => nearFraction(0.5, false)).toBe(true)
  await expect(page.locator('video')).not.toHaveClass('live-resting')
  const still = (await page.locator('.gallery-progress-segment').nth(1).boundingBox())!
  await page.mouse.click(still.x + still.width * 0.5, y)
  await expect(page.locator('.gallery-status')).toContainText('2 / 2')
})

test('starts another live slide from its beginning when its progress segment is clicked', async () => {
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeGalleryAllLive = true
  })
  await prepareQueue(2, true)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.evaluate(() => {
    ;(window as any).__liveSwitchStart = null
    document.addEventListener(
      'playing',
      (event) => {
        const video = event.target as HTMLVideoElement
        if (
          video.getAttribute('src') === 'https://fixture.douyinvod.com/live-1.mp4' &&
          (window as any).__liveSwitchStart === null
        )
          (window as any).__liveSwitchStart = video.currentTime
      },
      true
    )
  })
  const second = page.locator('.gallery-progress-segment').nth(1)
  const bounds = (await second.boundingBox())!
  // Click 70% into the other live segment: the switch starts the clip at 0,
  // not at the pointer's position inside that segment.
  await page.mouse.click(bounds.x + bounds.width * 0.7, bounds.y + bounds.height / 2)
  await expect(page.locator('.gallery-status')).toContainText('2 / 2')
  await expect
    .poll(() => page.evaluate(() => (window as any).__liveSwitchStart as number | null))
    .not.toBeNull()
  expect(await page.evaluate(() => (window as any).__liveSwitchStart as number)).toBeLessThan(0.5)
  await expect(page.locator('video')).not.toHaveClass('live-resting')
  await expect
    .poll(() =>
      page.locator('video').evaluate((node) => {
        const video = node as HTMLVideoElement
        return video.getAttribute('src') === 'https://fixture.douyinvod.com/live-1.mp4' && !video.paused
      })
    )
    .toBe(true)
})

test('shows gallery playback progress only on the active slide, including after replaying it', async () => {
  await prepareQueue(2, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: { ...preferences, autoplay: false }
  })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeGalleryImageCount = 4
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await expect(page.locator('.gallery-status')).toContainText('1 / 4')

  const segments = page.locator('.gallery-progress-segment')
  const progressValues = () =>
    segments.evaluateAll((nodes) =>
      nodes.map((node) => (node as HTMLElement).style.getPropertyValue('--segment-progress'))
    )
  await expect(segments).toHaveCount(4)
  await expect(page.locator('.gallery-music-seek .seek-bar')).toHaveCount(1)
  await expect(page.locator('.player-shell.is-active .player-main-controls button')).toHaveCount(5)
  const barWidths = await Promise.all([
    page.locator('.gallery-progress').evaluate((node) => node.getBoundingClientRect().width),
    page.locator('.gallery-music-seek .seek-bar').evaluate((node) => node.getBoundingClientRect().width)
  ])
  expect(barWidths[1]).toBeLessThan(barWidths[0])
  const [
    timeBox,
    musicSeekBox,
    musicBarBox,
    musicTimeBox,
    queuePositionBox,
    controlsBox,
    statusBox,
    stageBox
  ] = await Promise.all([
    page.locator('.player-time').boundingBox(),
    page.locator('.gallery-music-seek').boundingBox(),
    page.locator('.gallery-music-seek .seek-bar').boundingBox(),
    page.locator('.gallery-music-time').boundingBox(),
    page.locator('.player-queue-position').boundingBox(),
    page.locator('.playback-controls').boundingBox(),
    page.locator('.gallery-status').boundingBox(),
    page.locator('.stage').boundingBox()
  ])
  expect(timeBox).not.toBeNull()
  expect(musicSeekBox).not.toBeNull()
  expect(musicTimeBox).not.toBeNull()
  expect(musicSeekBox!.width).toBeGreaterThan(musicTimeBox!.width)
  expect(queuePositionBox).not.toBeNull()
  expect(controlsBox).not.toBeNull()
  expect(statusBox).not.toBeNull()
  expect(stageBox).not.toBeNull()
  expect(musicTimeBox!.x).toBeGreaterThanOrEqual(musicBarBox!.x + musicBarBox!.width)
  expect(musicTimeBox!.y + musicTimeBox!.height / 2).toBeCloseTo(
    musicSeekBox!.y + musicSeekBox!.height / 2,
    0
  )
  expect(
    Math.abs(queuePositionBox!.x + queuePositionBox!.width / 2 - (controlsBox!.x + controlsBox!.width / 2))
  ).toBeLessThan(2)
  // Page counter sits in the stage's bottom-right corner, clear of the title-bar controls above.
  expect(statusBox!.y + statusBox!.height).toBeGreaterThan(stageBox!.y + stageBox!.height - 60)
  expect(statusBox!.y).toBeGreaterThan(stageBox!.y + stageBox!.height / 2)
  expect(statusBox!.x).toBeGreaterThan(stageBox!.x + stageBox!.width / 2)
  expect(
    await page
      .locator('.gallery-progress')
      .evaluate((node) => node.parentElement?.classList.contains('player-footer'))
  ).toBe(true)
  await expect
    .poll(() => page.locator('.gallery-progress').evaluate((node) => getComputedStyle(node).columnGap))
    .toBe('3px')
  await page.getByRole('button', { name: '继续播放媒体', exact: true }).click()
  await expect
    .poll(() => page.locator('.stage video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0.5)
  await expect
    .poll(() =>
      page.locator('.player-time').evaluate((node) => {
        const video = document.querySelector('video')!
        const clock = (value: number) =>
          `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, '0')}`
        return node.textContent === `${clock(video.currentTime)} / ${clock(video.duration)}`
      })
    )
    .toBe(true)
  await expect
    .poll(() =>
      page.locator('.stage').evaluate((stage) => {
        const video = stage.querySelector('video')
        const segment = document.querySelector<HTMLElement>('.gallery-progress-segment[aria-selected="true"]')
        if (!video || !segment || !video.duration) return 1
        const progress = Number.parseFloat(segment.style.getPropertyValue('--segment-progress')) / 100
        return Math.abs(progress - video.currentTime / video.duration)
      })
    )
    .toBeLessThan(0.1)
  await page.locator('.stage video').evaluate((node) => node.dispatchEvent(new Event('ended')))
  await expect(page.locator('.gallery-status')).toContainText('2 / 4', { timeout: 1500 })
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.getByRole('tab', { name: '第 4 张', exact: true }).click()
  await expect(page.locator('.gallery-status')).toContainText('4 / 4')
  await expect.poll(progressValues).toEqual(['100%', '100%', '100%', '0%'])

  await page.getByRole('button', { name: '继续播放媒体', exact: true }).click()
  await expect.poll(async () => (await progressValues())[3]).not.toBe('0%')
  await page.getByRole('checkbox', { name: '轮播', exact: true }).click()
  await expect.poll(async () => (await progressValues())[3]).not.toBe('0%')
  expect(await progressValues()).toEqual(['100%', '100%', '100%', expect.any(String)])

  await page.locator('.stage img.gallery-image').click()
  await expect(page.getByRole('button', { name: '继续播放媒体', exact: true })).toBeVisible()
  await page.getByRole('tab', { name: '第 4 张', exact: true }).click()
  await expect(page.locator('.gallery-status')).toContainText('4 / 4')
  await expect(page.getByRole('checkbox', { name: '轮播', exact: true })).not.toBeChecked()
  await expect.poll(progressValues).toEqual(['100%', '100%', '100%', '0%'])
  await page.getByRole('button', { name: '继续播放媒体', exact: true }).click()
  await page.getByRole('checkbox', { name: '轮播', exact: true }).click()
  await expect.poll(async () => (await progressValues())[3]).not.toBe('0%')
  expect(await progressValues()).toEqual(['100%', '100%', '100%', expect.any(String)])
})

test('shows compact task cards with direct controls and clear errors at small sizes', async ({}, info) => {
  const { accountId } = await prepareQueue(3)
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  for (const label of ['自动采集任务', '收藏同步']) {
    const card = page.getByRole('region', { name: label, exact: true })
    await expect(card.getByRole('button')).toHaveText(['更新顶部', '向下采集', '停止'])
  }
  await expect(page.getByRole('button', { name: '核验状态', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '喜欢：采集一页', exact: true })).toHaveCount(0)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = true
  })
  await invoke('favoritesStart', { accountId })
  await expect.poll(async () => (await invoke('snapshot')).data.favorites?.errorCode).toBe('RATE_LIMITED')
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
  const fav = page.getByRole('region', { name: '收藏同步', exact: true })
  await expect(fav.getByRole('button', { name: '向下采集', exact: true })).toBeDisabled()
  await expect(
    page.getByRole('region', { name: '自动采集任务' }).getByRole('button', { name: '向下采集', exact: true })
  ).toBeEnabled()
  await screenshot(info.outputPath('tasks-unified.png'))
  await invoke('theme', { theme: 'light' })
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith('mylike://ui/'))!
    w.setSize(800, 640)
    w.webContents.setZoomFactor(1.5)
  })
  await expect
    .poll(() => page.locator('.task-center').evaluate((n) => n.scrollWidth - n.clientWidth))
    .toBeLessThanOrEqual(1)
  await screenshot(info.outputPath('tasks-unified-light-small.png'))
})

test('shows a concise dashboard with publication years and recent works', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(12)
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites?.status, { timeout: 40000 })
    .toBe('completed')
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await expect(page.getByRole('group', { name: '本地内容', exact: true })).toContainText('12')
  const overview = (await invoke('libraryOverview', { accountId })).data
  expect(overview).toMatchObject({ likes: 12, favorites: 3, overlap: 3, folders: 2 })
  expect(overview.years.reduce((sum: number, day: { count: number }) => sum + day.count, 0)).toBe(12)
  await expect(page.getByRole('region', { name: '内容来源分布' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '任务动态', exact: true })).toHaveCount(0)
  await expect(page.locator('.recent-work')).toHaveCount(4)
  await screenshot(info.outputPath('dashboard-complete.png'))
  await page.getByRole('region', { name: '作品年份分布' }).scrollIntoViewIfNeeded()
  await screenshot(info.outputPath('dashboard-trends.png'))
  const yearChart = page.getByRole('region', { name: '作品年份分布' })
  const firstYear = yearChart.locator('.chart-column').first()
  const yearLabel = ((await firstYear.getAttribute('aria-label')) ?? '').match(/^(\d{4}) 年/)?.[1]
  await firstYear.click()
  await expect(page.getByRole('heading', { name: '喜欢', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '年份筛选' })).toContainText(`${yearLabel} 年`)
  await expect(page.locator('.work-card').first()).toBeVisible()
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await yearChart.locator('.chart-column').first().click({ button: 'right' })
  await expect(yearChart).toContainText('按发布月份')
  await expect(yearChart.locator('.chart-column')).toHaveCount(12)
  await yearChart.locator('.chart-column').first().click()
  await expect(page.getByRole('heading', { name: '喜欢', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '年份筛选' })).toContainText(`${yearLabel} 年`)
  await expect(page.getByRole('combobox', { name: '月份筛选' })).toContainText('1 月')
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.getByRole('heading', { name: '收藏', exact: true })).toBeVisible()
})

test('automatically appends likes, favorites and folder pages without rereading previous pages', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  await prepareScrollableLibrary()
  const offsets = (source: string, folderId: string | null = null) =>
    app.evaluate(
      (_electron, { source, folderId }) =>
        (
          (globalThis as any).__libraryQueries as {
            source: string
            folderId?: string | null
            offset: number
            limit?: number
          }[]
        )
          .filter((row) => row.limit !== 1)
          .filter((row) => row.source === source && (row.folderId ?? null) === folderId)
          .map((row) => row.offset),
      { source, folderId }
    )
  for (const source of ['likes', 'favorites']) {
    if (source === 'favorites') await page.getByRole('button', { name: '收藏', exact: true }).click()
    await expect(page.locator('.list-caption')).toContainText('145 条内容')
    await expect(page.getByRole('button', { name: '加载更多内容', exact: true })).toHaveCount(0)
    const initial = (await offsets(source)).filter((offset) => offset === 0).length
    const firstHeight = await page
      .locator('.virtual-grid')
      .evaluate((node) => node.getBoundingClientRect().height)
    await scrollLibraryToEnd()
    await expect.poll(() => offsets(source)).toContain(60)
    await expect
      .poll(() => page.locator('.virtual-grid').evaluate((node) => node.getBoundingClientRect().height))
      .toBeGreaterThan(firstHeight)
    await scrollLibraryToEnd()
    await expect(page.locator('.library-load-status')).toHaveText('已显示全部内容')
    const loaded = await offsets(source)
    expect(loaded.filter((offset) => offset === 0)).toHaveLength(initial)
    expect(loaded.filter((offset) => offset === 60)).toHaveLength(1)
    expect(loaded.filter((offset) => offset === 120)).toHaveLength(1)
    expect(await page.locator('.work-card').count()).toBeLessThan(60)
    await scrollLibraryToEnd()
    await expect(page.getByRole('heading', { name: '队列作品 1', exact: true })).toBeVisible()
  }
  await chooseOption('收藏夹筛选', '大收藏夹 · 125')
  await expect(page.locator('.list-caption')).toContainText('125 条内容')
  for (const offset of [60, 120]) {
    const height = await page.locator('.virtual-grid').evaluate((node) => node.getBoundingClientRect().height)
    await scrollLibraryToEnd()
    await expect.poll(() => offsets('favorites', '9007199254740993999')).toContain(offset)
    await expect
      .poll(() => page.locator('.virtual-grid').evaluate((node) => node.getBoundingClientRect().height))
      .toBeGreaterThan(height)
  }
  await scrollLibraryToEnd()
  await expect(page.locator('.library-load-status')).toHaveText('已显示全部内容')
  await screenshot(info.outputPath('favorites-infinite-end.png'))
  await chooseOption('收藏夹筛选', '小收藏夹 · 7')
  await expect(page.locator('.list-caption')).toContainText('7 条内容')
  await expect(page.locator('.library-load-status')).toHaveText('已显示全部内容')
  expect(await offsets('favorites', '9007199254740993988')).toEqual([0])
})

test('switches content lists between paged and continuous scroll', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  await prepareScrollableLibrary()
  const likesOffsets = () =>
    app.evaluate(() =>
      ((globalThis as any).__libraryQueries as { source: string; offset: number; limit?: number }[])
        .filter((row) => row.limit !== 1)
        .filter((row) => row.source === 'likes')
        .map((row) => row.offset)
    )
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await chooseOption('内容列表浏览方式', '分页')
  await expect.poll(async () => (await invoke('snapshot')).data.appPreferences.libraryMode).toBe('paged')
  await app.evaluate(() => {
    ;(globalThis as any).__libraryQueries.length = 0
  })
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('145 条内容')
  // 按发布时间排序时不分页：下方的分页条隐藏，继续以连续滚动加载
  await expect(page.locator('.library-pagination')).toHaveCount(0)
  await expect(page.locator('.library-load-status')).toBeVisible()
  await chooseOption('排序方式', '按点赞量 ↓')
  await app.evaluate(() => {
    ;(globalThis as any).__libraryQueries.length = 0
  })
  await expect(page.locator('.library-pagination')).toBeVisible()
  await expect(page.locator('.library-page-numbers button[aria-current="page"]')).toHaveText('1')
  await expect.poll(likesOffsets).toEqual([0])
  await expect(page.locator('.library-load-status')).toHaveCount(0)
  await scrollLibraryToEnd()
  await page.waitForTimeout(600)
  expect(await likesOffsets()).toEqual([0])
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await expect(page.locator('.library-page-numbers button[aria-current="page"]')).toHaveText('2')
  await expect.poll(likesOffsets).toEqual([0, 60])
  await expect(page.locator('.work-card').first()).toBeVisible()
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await expect(page.locator('.library-page-numbers button[aria-current="page"]')).toHaveText('3')
  await expect.poll(likesOffsets).toEqual([0, 60, 120])
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeDisabled()
  const jumpField = page.getByRole('spinbutton', { name: '跳转到页码' })
  await jumpField.fill('1')
  await jumpField.press('Enter')
  await expect(page.locator('.library-page-numbers button[aria-current="page"]')).toHaveText('1')
  await expect.poll(likesOffsets).toEqual([0, 60, 120, 0])
  await screenshot(info.outputPath('library-paged.png'))
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await chooseOption('内容列表浏览方式', '连续滚动')
  await expect.poll(async () => (await invoke('snapshot')).data.appPreferences.libraryMode).toBe('scroll')
  await app.evaluate(() => {
    ;(globalThis as any).__libraryQueries.length = 0
  })
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('145 条内容')
  await expect(page.locator('.library-page-numbers button[aria-current="page"]')).toHaveText('1')
  await scrollLibraryToEnd()
  await expect.poll(likesOffsets).toContain(60)
  await scrollLibraryToEnd()
  await expect.poll(likesOffsets).toContain(120)
  await expect(page.locator('.library-load-status')).toHaveText('已显示全部内容')
})

test('keeps loaded cards after a next-page error and retries only when requested', async ({}, info) => {
  await prepareScrollableLibrary()
  await app.evaluate(() => {
    ;(globalThis as any).__failLibraryMore = true
  })
  await scrollLibraryToEnd()
  await expect(page.getByRole('alert')).toContainText('受控下一页读取失败')
  await expect(page.locator('.work-card').first()).toBeVisible()
  await expect(page.locator('.work-card').first()).toBeEnabled()
  await page.waitForTimeout(500)
  const attempts = () =>
    app.evaluate(
      () =>
        (globalThis as any).__libraryQueries.filter((row: any) => row.source === 'likes' && row.offset === 60)
          .length
    )
  expect(await attempts()).toBe(1)
  await screenshot(info.outputPath('infinite-retry.png'))
  await app.evaluate(() => {
    ;(globalThis as any).__failLibraryMore = false
  })
  const height = await page.locator('.virtual-grid').evaluate((node) => node.getBoundingClientRect().height)
  await page.getByRole('button', { name: '重试加载', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect.poll(attempts).toBe(2)
  await expect
    .poll(() => page.locator('.virtual-grid').evaluate((node) => node.getBoundingClientRect().height))
    .toBeGreaterThan(height)
  await scrollLibraryToEnd()
  await expect(page.locator('.library-load-status')).toHaveText('已显示全部内容')
})

test('discards delayed next pages after filter and account changes', async () => {
  await prepareScrollableLibrary(true)
  await app.evaluate(() => {
    ;(globalThis as any).__holdLibraryMore = true
  })
  await scrollLibraryToEnd()
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__releaseLibraryPage))
    .toBe('function')
  await scrollLibraryToEnd()
  await scrollLibraryToEnd()
  expect(
    await app.evaluate(
      () =>
        (globalThis as any).__libraryQueries.filter((row: any) => row.source === 'likes' && row.offset === 60)
          .length
    )
  ).toBe(1)
  await expect(page.locator('.work-card').first()).toBeEnabled()
  await page.getByRole('button', { name: '图集', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('72 条内容')
  await app.evaluate(() => {
    ;(globalThis as any).__holdLibraryMore = false
    ;(globalThis as any).__releaseLibraryPage()
    ;(globalThis as any).__releaseLibraryPage = null
  })
  await page.waitForTimeout(250)
  await expect(page.locator('.type-badge').filter({ hasText: '视频' })).toHaveCount(0)
  expect(await page.locator('.library-scroll').evaluate((node) => node.scrollTop)).toBe(0)
  await scrollLibraryToEnd()
  await expect(page.locator('.library-load-status')).toHaveText('已显示全部内容')
  await page.getByRole('button', { name: '全部内容', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('145 条内容')
  await app.evaluate(() => {
    ;(globalThis as any).__holdLibraryMore = true
  })
  await scrollLibraryToEnd()
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__releaseLibraryPage))
    .toBe('function')
  await invoke('createAccount', { name: '空白账号' })
  await expect(page.locator('.list-caption')).toContainText('0 条内容')
  await app.evaluate(() => {
    ;(globalThis as any).__holdLibraryMore = false
    ;(globalThis as any).__releaseLibraryPage()
  })
  await page.waitForTimeout(250)
  await expect(page.locator('.work-card')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '暂无内容', exact: true })).toBeVisible()
})

test('marks safe title and sidebar drag regions while keeping controls interactive', async () => {
  await prepareQueue(1)
  const regions = await page.evaluate(() => {
    const region = (selector: string) =>
      getComputedStyle(document.querySelector(selector)!).getPropertyValue('-webkit-app-region')
    return {
      bar: region('.window-bar'),
      header: region('.page-header'),
      brand: region('.brand'),
      search: region('.search-field'),
      button: region('.header-actions button'),
      sidebarTop: getComputedStyle(document.querySelector('.sidebar')!, '::before').getPropertyValue(
        '-webkit-app-region'
      )
    }
  })
  expect(regions).toEqual({
    bar: 'drag',
    header: 'drag',
    brand: 'drag',
    search: 'no-drag',
    button: 'no-drag',
    sidebarTop: 'drag'
  })
  await page.getByRole('searchbox', { name: '搜索内容', exact: true }).fill('队列')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await expect
    .poll(() =>
      page
        .locator('.player-heading')
        .evaluate((node) => getComputedStyle(node).getPropertyValue('-webkit-app-region'))
    )
    .toBe('drag')
  expect(
    await page
      .getByRole('button', { name: '返回内容库', exact: true })
      .evaluate((node) => getComputedStyle(node).getPropertyValue('-webkit-app-region'))
  ).toBe('no-drag')
  await page.getByRole('button', { name: '全屏', exact: true }).click()
  await expect
    .poll(() =>
      page
        .locator('.player-heading')
        .evaluate((node) => getComputedStyle(node).getPropertyValue('-webkit-app-region'))
    )
    .toBe('no-drag')
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: '喜欢', exact: true })).toBeVisible()
})

test('reports task history read failures without an empty-state claim and allows an explicit retry', async () => {
  await addAccount()
  // Intercept only this isolated app's history read; all other IPC retains its real trust checks.
  await app.evaluate(({ ipcMain }, channel) => {
    const handler = (ipcMain as any)._invokeHandlers.get(channel)
    if (!handler) throw new Error('Missing test IPC handler')
    ;(globalThis as any).__failHistory = true
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, command, input) =>
      command === 'unlikeHistory' && (globalThis as any).__failHistory
        ? { ok: false, error: { code: 'READ_FAILED', message: '受控历史读取失败' } }
        : handler(event, command, input)
    )
  }, CHANNEL)
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('受控历史读取失败')
  await expect(page.getByText('任务记录暂时无法读取', { exact: true })).toBeVisible()
  await expect(page.getByText('还没有任务', { exact: true })).toHaveCount(0)
  await app.evaluate(() => {
    ;(globalThis as any).__failHistory = false
  })
  await page.getByRole('button', { name: '重新读取', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '取消点赞任务', exact: true })).toContainText('暂无记录')
})

test('keeps history results scoped while changing records and accounts', async ({}, info) => {
  const accountId = await addAccount()
  await app.evaluate(
    ({ ipcMain }, { channel, accountId }) => {
      const handler = (ipcMain as any)._invokeHandlers.get(channel)
      if (!handler) throw new Error('Missing test IPC handler')
      const tasks = ['first-task', 'second-task'].map((id, index) => ({
        id,
        accountId,
        remoteId: 'fixture',
        mode: 'single',
        status: index ? 'completed' : 'paused',
        createdAt: Date.now() - index * 86400000,
        updatedAt: Date.now(),
        total: 1,
        pending: 0,
        inflight: 0,
        success: 0,
        failed: 0,
        unknown: 1,
        reason: '受控未知结果',
        errorCode: 'WRITE_UNKNOWN'
      }))
      ;(globalThis as any).__holdResult = true
      ;(globalThis as any).__verifiedTargets = []
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, command, input) => {
        if (input?.accountId === accountId) {
          if (command === 'unlikeHistory') return { ok: true, data: tasks }
          if (command === 'unlikeItems') {
            const second = input.taskId === 'second-task'
            if (second && (globalThis as any).__holdResult)
              await new Promise<void>((resolve) => {
                ;(globalThis as any).__releaseResult = resolve
              })
            return {
              ok: true,
              data: {
                total: 1,
                items: [
                  {
                    position: 0,
                    workId: second ? '7381234567890123457' : '7381234567890123456',
                    title: second ? '第二项结果' : '第一项结果',
                    status: 'unknown',
                    reason: null,
                    errorCode: 'WRITE_UNKNOWN'
                  }
                ]
              }
            }
          }
          if (command === 'unlikeVerify') {
            ;(globalThis as any).__verifiedTargets.push(input)
            return { ok: true, data: null }
          }
        }
        return handler(event, command, input)
      })
    },
    { channel: CHANNEL, accountId }
  )
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  await expect(page.getByText('第一项结果', { exact: true })).toBeVisible()
  await page.getByRole('combobox', { name: '取消点赞历史任务', exact: true }).click()
  await page.getByRole('option').nth(1).click()
  await expect(page.getByText('第一项结果', { exact: true })).toHaveCount(0)
  await expect(
    page
      .getByRole('region', { name: '取消点赞任务', exact: true })
      .locator('.simple-task-actions')
      .getByRole('button', { name: '检查结果', exact: true })
  ).toBeDisabled()
  await expect.poll(() => app.evaluate(() => typeof (globalThis as any).__releaseResult)).toBe('function')
  await app.evaluate(() => {
    ;(globalThis as any).__holdResult = false
    ;(globalThis as any).__releaseResult()
  })
  await expect(page.getByText('第二项结果', { exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: '取消点赞任务', exact: true })).toContainText(
    '有 1 条操作需要确认'
  )
  await page
    .getByRole('region', { name: '取消点赞任务', exact: true })
    .locator('.simple-task-actions')
    .getByRole('button', { name: '检查结果', exact: true })
    .click()
  await expect
    .poll(() => app.evaluate(() => (globalThis as any).__verifiedTargets))
    .toEqual([{ accountId, taskId: 'second-task', workId: '7381234567890123457' }])
  await screenshot(info.outputPath('tasks-unknown-results.png'))
  await invoke('createAccount', { name: '另一个账号' })
  await expect(page.getByRole('region', { name: '取消点赞任务', exact: true })).toContainText('暂无记录')
  await expect(page.getByText('第二项结果', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '检查结果', exact: true })).toHaveCount(0)
})

test('checks a fixed paged set of uncertain results without repeating writes or waiting for the write endpoint', async () => {
  const accountId = await addAccount()
  await app.evaluate(
    ({ ipcMain }, { channel, accountId }) => {
      const handler = (ipcMain as any)._invokeHandlers.get(channel)
      if (!handler) throw new Error('Missing test IPC handler')
      const task = {
        id: 'paged-uncertain-results',
        accountId,
        remoteId: 'fixture',
        source: 'likes',
        mode: 'batch',
        status: 'completed',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        total: 103,
        pending: 0,
        inflight: 0,
        success: 0,
        failed: 0,
        unknown: 103,
        reason: '受控未知结果',
        errorCode: 'TIMEOUT' as string | null
      }
      const items = Array.from({ length: 103 }, (_, index) => ({
        position: index,
        workId: String(7381234567890123456n + BigInt(index)),
        title: '需要检查的作品 ' + (index + 1),
        status: 'unknown',
        reason: null,
        errorCode: 'TIMEOUT'
      }))
      const globals = globalThis as any
      globals.__pagedVerified = []
      globals.__pagedReads = []
      globals.__unexpectedResultWrites = []
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, command, input) => {
        if (command === 'snapshot') {
          const result = await handler(event, command, input)
          if (result.ok)
            result.data.recovery = [
              { accountId, operation: 'unlike', code: 'RATE_LIMITED', retryAt: Date.now() + 60000 }
            ]
          return result
        }
        if (input?.accountId === accountId) {
          if (command === 'unlikeHistory') return { ok: true, data: [task] }
          if (command === 'unlikeItems') {
            const available = input.issuesOnly ? items.filter((item) => item.status === 'unknown') : items
            globals.__pagedReads.push({
              offset: input.offset,
              limit: input.limit,
              issuesOnly: !!input.issuesOnly
            })
            return {
              ok: true,
              data: {
                total: available.length,
                items: available.slice(input.offset, input.offset + input.limit)
              }
            }
          }
          if (command === 'unlikeVerify') {
            const item = items.find((item) => item.workId === input.workId)
            if (!item || item.status !== 'unknown') throw Error('Repeated or unexpected target')
            globals.__pagedVerified.push(input.workId)
            item.status = 'success'
            task.unknown--
            task.success++
            if (!task.unknown) {
              task.errorCode = null
              task.reason = '操作结果已保存。'
            }
            return { ok: true, data: task }
          }
          if (command === 'unlikeStart' || command === 'unlikeControl') {
            globals.__unexpectedResultWrites.push({ command, input })
            return { ok: false, error: { code: 'UNEXPECTED_WRITE', message: '检查结果不得重发写操作' } }
          }
        }
        return handler(event, command, input)
      })
    },
    { channel: CHANNEL, accountId }
  )
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  const task = page.getByRole('region', { name: '取消点赞任务', exact: true })
  await expect(task.locator('.task-badge')).toHaveText('待确认')
  await expect(task).toContainText('有 103 条操作需要确认')
  const check = task.locator('.simple-task-actions').getByRole('button', { name: '检查结果', exact: true })
  await expect(check).toBeEnabled()
  await check.click()
  await expect.poll(() => app.evaluate(() => (globalThis as any).__pagedVerified.length)).toBe(103)
  const result = await app.evaluate(() => ({
    verified: (globalThis as any).__pagedVerified,
    reads: (globalThis as any).__pagedReads,
    writes: (globalThis as any).__unexpectedResultWrites
  }))
  expect(result.verified).toEqual(
    Array.from({ length: 103 }, (_, index) => String(7381234567890123456n + BigInt(index)))
  )
  expect(result.reads.filter((read: any) => read.limit === 100)).toEqual([
    { offset: 0, limit: 100, issuesOnly: false },
    { offset: 100, limit: 100, issuesOnly: false }
  ])
  expect(result.writes).toEqual([])
  await expect(task.locator('.task-badge')).toHaveText('已完成')
  await expect(task).toContainText('已完成 103')
  await expect(
    task.locator('.simple-task-actions').getByRole('button', { name: '检查结果', exact: true })
  ).toHaveCount(0)
})

test('rejects failed login documents, reopens them with a real navigation and supports a successful manual reload', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeNavigationFailure = 'network'
  })
  expect(await invoke('login', { accountId })).toMatchObject({
    ok: false,
    error: { code: 'BROWSER_NOT_READY', message: expect.stringContaining('ERR_FAILED') }
  })
  expect((await invoke('snapshot')).data.engine.status).toBe('failed')
  const failedId = await app.evaluate(
    ({ BrowserWindow, session }, id) =>
      BrowserWindow.getAllWindows().find(
        (win) => win.webContents.session === session.fromPartition(`persist:mylike-${id}`)
      )!.id,
    accountId
  )
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeNavigationFailure = null
  })
  expect((await invoke('login', { accountId })).ok).toBe(true)
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  const reopenedId = await app.evaluate(
    ({ BrowserWindow, session }, id) =>
      BrowserWindow.getAllWindows().find(
        (win) => win.webContents.session === session.fromPartition(`persist:mylike-${id}`)
      )!.id,
    accountId
  )
  expect(reopenedId).not.toBe(failedId)
  expect(
    await app.evaluate(
      () =>
        ((globalThis as any).__mylikeTestCalls as string[]).filter(
          (url) => new URL(url).pathname === '/user/self'
        ).length
    )
  ).toBe(2)

  await invoke('releaseEngine')
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeNavigationFailure = 'http'
  })
  expect(await invoke('login', { accountId })).toMatchObject({
    ok: false,
    error: { code: 'BROWSER_NOT_READY', message: expect.stringContaining('HTTP 503') }
  })
  expect((await invoke('snapshot')).data.engine.status).toBe('failed')
  await app.evaluate(({ BrowserWindow, session }, id) => {
    ;(globalThis as any).__mylikeNavigationFailure = null
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.session === session.fromPartition(`persist:mylike-${id}`))!
      .webContents.reload()
  }, accountId)
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data.engine.status).toBe('ready')
})

test('keeps an HTTP 403 challenge document interactive and verifies only after its visible challenge clears', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeNavigationFailure = 'challenge'
  })
  expect((await invoke('login', { accountId })).ok).toBe(true)
  await new Promise((resolve) => setTimeout(resolve, 1600))
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'visible' },
    authentication: { status: 'waiting' }
  })
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/profile/self/'))
    )
  ).toBe(false)
  expect(
    (await invoke('runtimeEvents', { accountId })).data.some(
      (event: any) => event.code === 'BROWSER_NOT_READY'
    )
  ).toBe(false)
  await remoteChallenge(accountId, 'none')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data.engine.status).toBe('ready')
})

test('reports a renderer crash during initial login immediately with its native reason instead of a later loading timeout', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId, 'page')
  const opening = invoke('login', { accountId })
  try {
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleasePage))
      .toBe('function')
    // The held document response is served before Chromium finishes creating the
    // renderer, and forcefullyCrashRenderer() on a process-less webContents is a
    // no-op that never reports a crash. Wait for a real renderer first.
    await expect
      .poll(
        () =>
          app.evaluate(
            ({ BrowserWindow, session }, id) =>
              BrowserWindow.getAllWindows()
                .find((win) => win.webContents.session === session.fromPartition(`persist:mylike-${id}`))
                ?.webContents.getOSProcessId() ?? 0,
            accountId
          ),
        { message: 'Expected the login window to own a live renderer before crashing it' }
      )
      .toBeGreaterThan(0)
    const began = Date.now()
    const details = await app.evaluate(
      ({ BrowserWindow, session }, id) =>
        new Promise<{ reason: string; exitCode: number }>((resolve) => {
          const win = BrowserWindow.getAllWindows().find(
            (win) => win.webContents.session === session.fromPartition(`persist:mylike-${id}`)
          )!
          win.webContents.once('render-process-gone', (_event, details) =>
            resolve({ reason: details.reason, exitCode: details.exitCode })
          )
          win.webContents.forcefullyCrashRenderer()
        }),
      accountId
    )
    expect(await opening).toMatchObject({
      ok: false,
      error: {
        code: 'BROWSER_CRASHED',
        message: expect.stringContaining(`${details.reason}，退出码 ${details.exitCode}`)
      }
    })
    expect(Date.now() - began).toBeLessThan(testTimeout(5000))
    await expect
      .poll(async () =>
        (await invoke('runtimeEvents', { accountId })).data.some(
          (event: any) =>
            event.kind === 'engine' &&
            event.code === 'BROWSER_CRASHED' &&
            event.message.includes(`${details.reason}，退出码 ${details.exitCode}`)
        )
      )
      .toBe(true)
    expect(
      (await invoke('runtimeEvents', { accountId })).data.some(
        (event: any) => event.code === 'BROWSER_NOT_READY'
      )
    ).toBe(false)
    expect((await invoke('snapshot')).data.engine.status).toBe('failed')
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__mylikeReleasePage?.()
    })
    await opening
  }
})

test('cancels a still-loading login on close without waiting for navigation timeout or binding another account', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId, 'page')
  const opening = invoke('login', { accountId })
  try {
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleasePage))
      .toBe('function')
    await closeRemoteWindow(accountId)
    await expect.poll(async () => (await invoke('snapshot')).data.busy).toBe(false)
    expect(await opening).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    const other = (await invoke('createAccount', { name: '加载取消后的另一个账号' })).data
    expect((await invoke('snapshot')).data).toMatchObject({
      activeAccountId: other.id,
      authentication: null,
      engine: { status: 'stopped' }
    })
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__mylikeReleasePage?.()
    })
    await opening
  }
  expect(
    (await invoke('snapshot')).data.accounts.find((account: any) => account.id === accountId).remoteId
  ).toBeNull()
})

test('keeps collected work playable during a slow same-filter background refresh', async () => {
  const { accountId } = await prepareQueue(2)
  const card = page.getByRole('button', { name: /队列作品 1/ })
  await expect(card).toBeVisible()
  await app.evaluate(({ ipcMain }, channel) => {
    const handler = (ipcMain as any)._invokeHandlers.get(channel)
    ;(globalThis as any).__holdLibraryRefresh = true
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, command, input) => {
      if (command === 'query' && input.source !== 'favorites' && (globalThis as any).__holdLibraryRefresh)
        await new Promise<void>((resolve) => {
          ;(globalThis as any).__releaseLibraryRefresh = resolve
        })
      return handler(event, command, input)
    })
  }, CHANNEL)
  await invoke('collectPage', { accountId, continue: false })
  try {
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).__releaseLibraryRefresh))
      .toBe('function')
    await expect(card).toBeEnabled()
    await card.click()
    await expect(page.getByRole('region', { name: '播放器', exact: true })).toBeVisible()
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__holdLibraryRefresh = false
      ;(globalThis as any).__releaseLibraryRefresh?.()
    })
  }
})

test('waits for page SDK initialization before sending hidden collection requests', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeSlowPageSdk = true
  })
  const collecting = invoke('collectPage', { accountId, continue: false })
  try {
    await expect.poll(() => app.evaluate(() => typeof (globalThis as any).__releasePageSdk)).toBe('function')
    await page.waitForTimeout(1500)
    expect(
      await app.evaluate(
        () =>
          ((globalThis as any).__mylikeTestCalls as string[]).filter((url) => url.includes('/aweme/v1/'))
            .length
      )
    ).toBe(0)
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__releasePageSdk?.()
    })
  }
  expect((await collecting).data).toMatchObject({ received: 1, added: 1 })
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/v1/'))
        .every((url) => url.includes('_fixture_sdk=page-main-world'))
    )
  ).toBe(true)
})

test('wakes on changed login credentials, cancels a stale ten-second probe and still requires matching identity', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
    ;(globalThis as any).__mylikeSlowFirstIdentity = true
    ;(globalThis as any).__identityDelayMs = 10000
  })
  await invoke('login', { accountId })
  await expect
    .poll(() =>
      app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/profile/self/'))
      )
    )
    .toBe(true)
  const hint = (value: string) =>
    app.evaluate(
      async ({ session }, { accountId, value }) => {
        await session.fromPartition(`persist:mylike-${accountId}`).cookies.set({
          url: 'https://www.douyin.com',
          name: 'sessionid',
          value,
          secure: true,
          httpOnly: true
        })
      },
      { accountId, value }
    )
  await hint('fixture-session-not-proof')
  await expect
    .poll(
      () =>
        app.evaluate(
          () =>
            ((globalThis as any).__mylikeTestCalls as string[]).filter((url) =>
              url.includes('/profile/self/')
            ).length
        ),
      { timeout: 4000 }
    )
    .toBeGreaterThan(1)
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'visible' },
    accounts: [{ remoteId: null }]
  })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
  })
  await hint('fixture-session-logged-in')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication, { timeout: 4000 }).toBeNull()
  expect((await invoke('snapshot')).data.engine.status).toBe('ready')
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events).toEqual([])
  expect(JSON.stringify(events)).not.toMatch(/fixture-session|MS4wLjAB_fixture_identity/)
})

test('polls login every two seconds after an HTTP 200 identity rejection and closes without a cookie hint or thirty-second cooldown', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeIdentityRejected = true
  })
  await invoke('login', { accountId })
  await expect
    .poll(
      () =>
        app.evaluate(
          () =>
            ((globalThis as any).__mylikeTestCalls as string[]).filter((url) =>
              url.includes('/profile/self/')
            ).length
        ),
      { timeout: 6000 }
    )
    .toBeGreaterThanOrEqual(2)
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'visible' },
    accounts: [{ remoteId: null }]
  })
  expect((await invoke('runtimeEvents', { accountId })).data).toEqual([])
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeIdentityRejected = false
  })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication, { timeout: 4000 }).toBeNull()
  expect((await invoke('snapshot')).data.engine.status).toBe('ready')
  expect((await invoke('snapshot')).data.accounts[0].remoteId).toBeTruthy()
  expect((await invoke('runtimeEvents', { accountId })).data).toEqual([])
})

test('persists only exceptions and confirmed ends per account with a prominent verify button and MB sizes', async ({}, info) => {
  const { accountId } = await prepareQueue(2)
  const collectionBackground = await page
    .locator('html')
    .evaluate((node) => getComputedStyle(node).getPropertyValue('--accent').trim())
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  const verify = page.getByRole('button', { name: '核验状态', exact: true })
  expect(await verify.evaluate((node) => getComputedStyle(node).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
  expect(collectionBackground).toBeTruthy()
  const rect = await verify.boundingBox()
  expect(Math.round(rect!.height)).toBeGreaterThanOrEqual(44)
  expect(Math.round(rect!.width)).toBeGreaterThanOrEqual(144)
  await expect(page.getByRole('button', { name: '从头遍历', exact: true })).toHaveCount(0)
  expect((await invoke('collectionStart', { accountId, mode: 'full' })).error.code).toBe('INVALID_INPUT')
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeRateLimited = true
  })
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('paused')
  await page.getByText('诊断与运行记录', { exact: true }).click()
  const history = page.getByRole('list', { name: '运行记录', exact: true })
  await expect(history).toContainText('确认触底')
  await expect(history).not.toContainText('接口已返回')
  await expect(history).not.toContainText('已开始')
  const failureRows = history.locator('li').filter({ hasText: '限流' })
  await expect(failureRows).toHaveCount(1)
  await expect(failureRows.locator('details')).not.toHaveAttribute('open', '')
  await failureRows.getByText('诊断详情', { exact: true }).click()
  await expect(history).toContainText('HTTP 429')
  await expect(history).toContainText('RATE_LIMITED')
  await expect(history).toContainText('返回类型')
  await screenshot(info.outputPath('runtime-events-dark.png'))
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await expect(page.getByRole('group', { name: '数据占用', exact: true })).toContainText('MB')
  await app.close()
  await launch()
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events.some((event: any) => event.code === 'END_CONFIRMED')).toBe(true)
  expect(events.some((event: any) => event.kind === 'task' && event.code === 'RATE_LIMITED')).toBe(true)
  const other = (await invoke('createAccount', { name: '独立运行记录' })).data
  expect((await invoke('runtimeEvents', { accountId: other.id })).data).toEqual([])
  expect((await invoke('runtimeEvents', { accountId })).error.code).toBe('ACCOUNT_CHANGED')
})

test('does not commit a temporary empty terminal response when rechecking returns more available works', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate((_electron, workId) => {
    ;(globalThis as any).__mylikeLikedPages = {
      '0': [
        { aweme_list: [], has_more: 0, max_cursor: '0' },
        { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '10' }
      ],
      '10': { aweme_list: [], has_more: 0, max_cursor: '0' }
    }
  }, workId)
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect.poll(async () => (await invoke('snapshot')).data.collectionActivity).toBe('confirming')
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    status: 'running',
    cursor: '0',
    pages: 0
  })
  expect((await invoke('query', { accountId })).data.total).toBe(0)
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 15000 })
    .toBe('completed')
  expect((await invoke('query', { accountId })).data.total).toBe(1)
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/favorite/'))
        .map((url) => new URL(url).searchParams.get('max_cursor'))
    )
  ).toEqual(['0', '0', '10', '10'])
})

test('rechecks the retained terminal cursor after head updates and restart without a full rescan', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate((_electron, workId) => {
    ;(globalThis as any).__mylikeLikedPages = {
      '0': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '10' },
      '10': { aweme_list: [], has_more: 0, max_cursor: '0' }
    }
  }, workId)
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ status: 'completed', tailCursor: '10' })
  await app.evaluate((_electron, workId) => {
    ;(globalThis as any).__mylikeLikedPages = {
      '0': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '99' }
    }
  }, workId)
  await page.getByRole('button', { name: '更新顶部', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ mode: 'incremental', status: 'completed', tailCursor: '10' })
  await app.close()
  await launch()
  await installPlatform(accountId)
  await app.evaluate((_electron, workId) => {
    ;(globalThis as any).__mylikeLikedPages = {
      '10': { aweme_list: [{ aweme_id: String(BigInt(workId) + 1n) }], has_more: 1, max_cursor: '20' },
      '20': { aweme_list: [], has_more: 0, max_cursor: '0' }
    }
  }, workId)
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  await page
    .getByRole('region', { name: '自动采集任务' })
    .getByRole('button', { name: '向下采集', exact: true })
    .click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ mode: 'recheck', status: 'completed', tailCursor: '20', added: 1 })
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/favorite/'))
        .map((url) => new URL(url).searchParams.get('max_cursor'))
    )
  ).toEqual(['10', '20', '20'])
})

for (const outcome of ['overlap', 'terminal-empty']) {
  test(`updates new likes independently of paused history on ${outcome} and resumes the original deep cursor after restart`, async ({}, info) => {
    const accountId = await addAccount()
    await installPlatform(accountId)
    const deep = '9007199254740993988'
    await app.evaluate(
      (_electron, { workId, deep }) => {
        ;(globalThis as any).__mylikeLikedPages = {
          '0': { aweme_list: [{ aweme_id: workId, desc: '历史作品' }], has_more: 1, max_cursor: deep }
        }
        ;(globalThis as any).__mylikeHoldLikesAt = deep
      },
      { workId, deep }
    )
    const previous = (await invoke('collectionStart', { accountId, mode: 'update' })).data
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleaseLikes))
      .toBe('function')
    await invoke('collectionControl', { accountId, taskId: previous.id, action: 'pause' })
    await app.evaluate(
      (_electron, { workId, outcome }) => {
        ;(globalThis as any).__mylikeHoldLikesAt = null
        ;(globalThis as any).__mylikeReleaseLikes()
        ;(globalThis as any).__mylikeTestCalls.length = 0
        ;(globalThis as any).__mylikeLikedPages =
          outcome === 'terminal-empty'
            ? { '0': { aweme_list: [], has_more: 0, max_cursor: '0' } }
            : {
                '0': {
                  aweme_list: [
                    { aweme_id: workId },
                    { aweme_id: String(BigInt(workId) + 1n), desc: '新点赞一' }
                  ],
                  has_more: 1,
                  max_cursor: '10'
                },
                '10': {
                  aweme_list: [
                    { aweme_id: String(BigInt(workId) + 2n), desc: '新点赞二', create_time: 1500000000 }
                  ],
                  has_more: 1,
                  max_cursor: '20'
                },
                '20': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '30' }
              }
      },
      { workId, outcome }
    )
    await page.getByRole('button', { name: '更新顶部', exact: true }).click()
    await expect
      .poll(async () => (await invoke('snapshot')).data.collection)
      .toMatchObject({
        mode: 'incremental',
        phase: 'head',
        status: 'completed',
        backfillCursor: deep,
        added: outcome === 'overlap' ? 2 : 0,
        pages: outcome === 'overlap' ? 3 : 1
      })
    expect((await invoke('snapshot')).data.collection.id).not.toBe(previous.id)
    expect((await invoke('query', { accountId })).data.total).toBe(outcome === 'overlap' ? 3 : 1)
    expect(
      await app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[])
          .filter((url) => url.includes('/aweme/favorite/'))
          .map((url) => new URL(url).searchParams.get('max_cursor'))
      )
    ).toEqual(outcome === 'overlap' ? ['0', '10', '20'] : ['0', '0'])
    await expect(page.getByRole('button', { name: '向下采集', exact: true })).toBeVisible()
    await screenshot(info.outputPath(`incremental-${outcome}.png`))
    await page.getByRole('button', { name: '连接与任务', exact: true }).click()
    await expect(page.getByRole('region', { name: '自动采集任务' })).toContainText('已完成')
    if (outcome === 'overlap') {
      await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((win) =>
          win.webContents.getURL().startsWith('mylike://ui/')
        )!
        win.setSize(800, 640)
        win.webContents.setZoomFactor(1.5)
      })
      await expect
        .poll(() => page.locator('.task-center').evaluate((node) => node.scrollWidth - node.clientWidth))
        .toBeLessThanOrEqual(1)
      await page.getByRole('button', { name: '喜欢', exact: true }).click()
      await expect(page.getByRole('button', { name: '更新顶部', exact: true })).toBeVisible()
      expect(
        await page.locator('.main-area').evaluate((node) => node.scrollWidth - node.clientWidth)
      ).toBeLessThanOrEqual(1)
      await screenshot(info.outputPath('incremental-small.png'))
    }
    await app.close()
    await launch()
    await installPlatform(accountId)
    await app.evaluate(
      (_electron, { workId, deep }) => {
        ;(globalThis as any).__mylikeLikedPages = {
          [deep]: { aweme_list: [{ aweme_id: String(BigInt(workId) + 3n) }], has_more: 0, max_cursor: '0' }
        }
      },
      { workId, deep }
    )
    await page.getByRole('button', { name: '向下采集', exact: true }).click()
    await expect
      .poll(async () => (await invoke('snapshot')).data.collection)
      .toMatchObject({ phase: 'backfill', status: 'completed', added: 1 })
    expect(
      await app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[])
          .filter((url) => url.includes('/aweme/favorite/'))
          .map((url) => new URL(url).searchParams.get('max_cursor'))
      )
    ).toEqual([deep, deep])
    expect((await invoke('query', { accountId })).data.total).toBe(outcome === 'overlap' ? 4 : 2)
  })
}

test('continues an interrupted incremental update without restarting on its newly saved head rows', async () => {
  const { accountId, ids } = await prepareQueue(1)
  await app.evaluate(
    (_electron, { workId, old }) => {
      ;(globalThis as any).__mylikeLikedPages = {
        '0': { aweme_list: [{ aweme_id: String(BigInt(workId) + 20n) }], has_more: 1, max_cursor: '10' },
        '10': { aweme_list: [{ aweme_id: String(BigInt(workId) + 21n) }], has_more: 1, max_cursor: '20' },
        '20': { aweme_list: [{ aweme_id: old }], has_more: 1, max_cursor: '30' }
      }
      ;(globalThis as any).__mylikeHoldLikesAt = '10'
    },
    { workId, old: ids[0] }
  )
  await page.getByRole('button', { name: '更新顶部', exact: true }).click()
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleaseLikes))
    .toBe('function')
  const task = (await invoke('snapshot')).data.collection
  expect(task).toMatchObject({ mode: 'incremental', cursor: '10', pages: 1, added: 1 })
  await invoke('collectionControl', { accountId, taskId: task.id, action: 'pause' })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeReleaseLikes()
  })
  await app.close()
  await launch()
  await installPlatform(accountId)
  await app.evaluate(
    (_electron, { workId, old }) => {
      ;(globalThis as any).__mylikeLikedPages = {
        '10': { aweme_list: [{ aweme_id: String(BigInt(workId) + 21n) }], has_more: 1, max_cursor: '20' },
        '20': { aweme_list: [{ aweme_id: old }], has_more: 1, max_cursor: '30' }
      }
    },
    { workId, old: ids[0] }
  )
  await page.getByRole('button', { name: '更新顶部', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({
      id: task.id,
      mode: 'incremental',
      status: 'completed',
      added: 2,
      pages: 3,
      backfillCursor: null
    })
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/favorite/'))
        .map((url) => new URL(url).searchParams.get('max_cursor'))
    )
  ).toEqual(['10', '20'])
  expect((await invoke('query', { accountId })).data.total).toBe(3)
})

test('guides a verified empty account to collection and keeps a breathing task indicator through page waits', async ({}, info) => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await expect(page.getByRole('button', { name: '打开抖音登录', exact: true })).toBeVisible()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
  })
  await invoke('login', { accountId })
  await expect
    .poll(() =>
      app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/profile/self/'))
      )
    )
    .toBe(true)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
  })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication, { timeout: 5000 }).toBeNull()
  await expect(page.getByRole('heading', { name: '开始收录喜欢', exact: true })).toBeVisible()
  await expect(page.locator('.empty-state')).toContainText('向下采集')
  await expect(page.locator('.empty-state')).toContainText('采集途中也可以观看已收录的视频')
  await expect(page.getByRole('button', { name: '打开抖音登录', exact: true })).toHaveCount(0)
  await screenshot(info.outputPath('logged-in-empty-dark.png'))
  await page.getByRole('button', { name: '切换主题' }).click()
  await screenshot(info.outputPath('logged-in-empty-light.png'))
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.getByRole('heading', { name: '开始收录收藏', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '开始同步', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeLongCollection = true
    ;(globalThis as any).__mylikeHoldLikesAt = '0'
  })
  await page.getByRole('button', { name: '开始采集', exact: true }).click()
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleaseLikes))
    .toBe('function')
  await expect(page.getByRole('heading', { name: '正在收录内容', exact: true })).toBeVisible()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const dot = page.locator('.activity-dot')
  await expect(dot).toBeVisible()
  await expect(dot).toHaveCSS('animation-name', 'task-breathe')
  await expect(dot).toHaveCSS('animation-duration', '2.4s')
  const originalDot = await dot.elementHandle()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = '1'
    ;(globalThis as any).__mylikeReleaseLikes()
  })
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.pages).toBe(1)
  await expect
    .poll(async () => (await invoke('snapshot')).data.busy, { intervals: [50], timeout: 2000 })
    .toBe(false)
  expect(await originalDot!.evaluate((node) => node.isConnected)).toBe(true)
  await expect(page.getByRole('button', { name: /测试视频：喜欢的日常/ })).toBeEnabled()
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  await expect(page.locator('.task-working')).toBeVisible()
  expect(
    await page.locator('.task-working').evaluate((node) => getComputedStyle(node, '::after').animationName)
  ).toBe('task-breathe')
  await screenshot(info.outputPath('task-breathing-light.png'))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(dot).toHaveCSS('animation-name', 'none')
  await page
    .getByRole('region', { name: '自动采集任务', exact: true })
    .getByRole('button', { name: '停止', exact: true })
    .click()
  await expect(dot).toHaveCount(0)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeReleaseLikes?.()
  })
})

test('rechecks an empty liked-page cursor instead of skipping it and confirms the final marker', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate((_electron, workId) => {
    ;(globalThis as any).__mylikeLikedPages = {
      '0': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '10' },
      '10': [
        { aweme_list: [], has_more: 1, max_cursor: '20' },
        { aweme_list: [{ aweme_id: String(BigInt(workId) + 1n) }], has_more: 1, max_cursor: '30' }
      ],
      '30': { aweme_list: [], has_more: 0, max_cursor: '0' }
    }
  }, workId)
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection, { timeout: 35000 })
    .toMatchObject({ status: 'completed', pages: 3, added: 2, received: 2, errorCode: null })
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/favorite/'))
        .map((url) => new URL(url).searchParams.get('max_cursor'))
    )
  ).toEqual(['0', '10', '10', '30', '30'])
})

test('recovers works behind stable empty liked pages and restarts from the original anchor when paused during a probe', async () => {
  test.setTimeout(testTimeout(90000))
  const accountId = await addAccount()
  await installPlatform(accountId)
  const prepare = async (hold: boolean) =>
    app.evaluate(
      async ({ session }, { accountId, workId, hold }) => {
        await session.fromPartition(`persist:mylike-${accountId}`).cookies.set({
          url: 'https://www.douyin.com',
          name: 'msToken',
          value: 'fixture-page-token',
          secure: true
        })
        ;(globalThis as any).__mylikeHoldLikesAt = hold ? '30' : null
        ;(globalThis as any).__mylikeLikedPages = {
          '0': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '10' },
          '10': { aweme_list: [], has_more: 1, max_cursor: '20' },
          '20': { aweme_list: [], has_more: 1, max_cursor: '30' },
          '30': { aweme_list: [{ aweme_id: String(BigInt(workId) + 1n) }], has_more: 0, max_cursor: '0' }
        }
      },
      { accountId, workId, hold }
    )
  await prepare(true)
  const task = (await invoke('collectionStart', { accountId, mode: 'update' })).data
  await expect
    .poll(
      () =>
        app.evaluate(() =>
          ((globalThis as any).__mylikeTestCalls as string[]).some(
            (url) => new URL(url).searchParams.get('max_cursor') === '30'
          )
        ),
      { timeout: 25000 }
    )
    .toBe(true)
  expect((await invoke('snapshot')).data.collection).toMatchObject({ cursor: '10', pages: 1, added: 1 })
  await invoke('collectionControl', { accountId, taskId: task.id, action: 'pause' })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeReleaseLikes?.()
  })
  await app.close()
  await launch()
  await installPlatform(accountId)
  await prepare(false)
  await invoke('collectionControl', { accountId, taskId: task.id, action: 'resume' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection, { timeout: 25000 })
    .toMatchObject({
      status: 'completed',
      cursor: '0',
      pages: 2,
      added: 2,
      tailCursor: '30'
    })
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  const requests = await app.evaluate(() =>
    ((globalThis as any).__mylikeTestCalls as string[])
      .filter((url) => url.includes('/aweme/favorite/'))
      .map((url) => ({
        cursor: new URL(url).searchParams.get('max_cursor'),
        token: new URL(url).searchParams.get('msToken'),
        sdk: new URL(url).searchParams.get('_fixture_sdk')
      }))
  )
  expect(requests.map((request) => request.cursor)).toEqual(['10', '10', '20', '20', '30', '30'])
  expect(
    requests.every((request) => request.token === 'fixture-page-token' && request.sdk === 'page-main-world')
  ).toBe(true)
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events.filter((event: any) => event.code === 'END_CONFIRMED')).toHaveLength(1)
  expect(JSON.stringify(events)).not.toContain('fixture-page-token')
})

for (const mode of ['advancing', 'stagnant']) {
  test(`keeps an ${mode} empty tail as a neutral pause with the original checkpoint and resumes after restart`, async ({}, info) => {
    test.setTimeout(testTimeout(120000))
    const accountId = await addAccount()
    await installPlatform(accountId)
    await app.evaluate(
      (_electron, { mode, workId }) => {
        const pages: Record<string, unknown> = {
          '0': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '10' }
        }
        for (let i = 10; i <= 15; i++)
          pages[String(i)] = {
            aweme_list: [],
            has_more: 1,
            max_cursor: mode === 'advancing' ? String(i + 1) : '0'
          }
        ;(globalThis as any).__mylikeLikedPages = pages
      },
      { mode, workId }
    )
    await invoke('collectionStart', { accountId, mode: 'update' })
    await expect
      .poll(async () => (await invoke('snapshot')).data.collection, { timeout: 90000 })
      .toMatchObject({
        status: 'paused',
        pages: 1,
        received: 1,
        added: 1,
        cursor: '10',
        errorCode: 'NO_AVAILABLE_ITEMS'
      })
    expect((await invoke('query', { accountId })).data.total).toBe(1)
    const cursors = await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/favorite/'))
        .map((url) => new URL(url).searchParams.get('max_cursor'))
    )
    expect(cursors).toEqual(
      mode === 'advancing'
        ? ['0', ...['10', '11', '12', '13', '14', '15'].flatMap((cursor) => [cursor, cursor])]
        : ['0', '10', '10', '10']
    )
    await page.getByRole('button', { name: '连接与任务', exact: true }).click()
    const task = page.getByRole('region', { name: '自动采集任务' })
    await expect(page.getByRole('region', { name: '账号状态' })).toContainText('核验状态')
    await expect(task).not.toContainText(/断点|游标|待复查|尚未确认末尾/)
    await expect(task.getByRole('alert')).toHaveCount(0)
    await screenshot(info.outputPath(`empty-tail-${mode}.png`))
    await app.close()
    await launch()
    await installPlatform(accountId)
    await app.evaluate((_electron, workId) => {
      ;(globalThis as any).__mylikeLikedPages = {
        '10': { aweme_list: [{ aweme_id: String(BigInt(workId) + 1n) }], has_more: 0, max_cursor: '0' }
      }
    }, workId)
    await page.getByRole('button', { name: '连接与任务', exact: true }).click()
    await page
      .getByRole('region', { name: '自动采集任务' })
      .getByRole('button', { name: '向下采集', exact: true })
      .click()
    await expect
      .poll(async () => (await invoke('snapshot')).data.collection)
      .toMatchObject({ status: 'completed', pages: 2, added: 2, errorCode: null })
    expect((await invoke('query', { accountId })).data.total).toBe(2)
    expect(
      await app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[])
          .filter((url) => url.includes('/aweme/favorite/'))
          .map((url) => new URL(url).searchParams.get('max_cursor'))
      )
    ).toEqual(['10', '10'])
  })
}

test('auto-closes first login with an ordinary SMS code dialog and captcha input', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
    ;(globalThis as any).__mylikeLoginMarkup =
      '<section role="dialog" class="captcha-container" style="position:fixed;left:50px;top:50px;width:400px;height:300px;background:white"><h2>验证码登录</h2><label for="captcha-code">验证码</label><input id="captcha-code" style="width:200px;height:40px"><button>获取验证码</button></section>'
  })
  expect((await invoke('login', { accountId })).ok).toBe(true)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
  })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'ready' },
    accounts: [{ remoteId: 'MS4wLjAB_fixture_identity_1' }]
  })
})

test('auto-closes login after DOM readiness without waiting for a slow page image', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeSlowLoginResource = true
  })
  const opening = invoke('login', { accountId })
  try {
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).__releaseLoginResource))
      .toBe('function')
    await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('ready')
    expect((await invoke('snapshot')).data.accounts[0].remoteId).toBe('MS4wLjAB_fixture_identity_1')
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__releaseLoginResource?.()
    })
    await opening
  }
})

test('auto-closes login after the initial navigation is replaced by a login redirect', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeRedirectLogin = true
  })
  expect((await invoke('login', { accountId })).ok).toBe(true)
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'ready' },
    accounts: [{ remoteId: 'MS4wLjAB_fixture_identity_1' }]
  })
})

for (const source of ['likes', 'favorites']) {
  test(`pauses ${source} on repeated content despite advancing cursors without discarding its checkpoint`, async () => {
    const accountId = await addAccount()
    await installPlatform(accountId)
    await app.evaluate((_electron, source) => {
      ;(globalThis as any).__mylikeReplayCollection = source === 'likes'
      ;(globalThis as any).__favoriteReplayPage = source === 'favorites'
    }, source)
    await invoke(source === 'likes' ? 'collectionStart' : 'favoritesStart', {
      accountId,
      ...(source === 'likes' ? { mode: 'update' } : {})
    })
    const current = async () => {
      const snapshot = (await invoke('snapshot')).data
      return source === 'likes' ? snapshot.collection : snapshot.favorites
    }
    await expect.poll(current).toMatchObject({
      status: 'paused',
      pages: 2,
      cursor: '2',
      received: 2,
      added: 1,
      errorCode: 'CURSOR_STALLED'
    })
    await page.waitForTimeout(1500)
    expect(await current()).toMatchObject({ status: 'paused', pages: 2, cursor: '2' })
  })
}

test('auto-verifies first login, ignores hidden templates and captions, and keeps visible challenges open until cleared', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
  })
  expect((await invoke('login', { accountId })).ok).toBe(true)
  await remoteChallenge(accountId, 'hidden')
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
  })
  await expect
    .poll(async () => (await invoke('snapshot')).data.accounts[0].remoteId)
    .toBe('MS4wLjAB_fixture_identity_1')
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('ready')
  await invoke('login', { accountId })
  await remoteChallenge(accountId, 'visible')
  await page.waitForTimeout(2800)
  expect((await invoke('snapshot')).data.engine.status).toBe('visible')
  await remoteChallenge(accountId, 'none')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data.engine.status).toBe('ready')
})

for (const shape of ['html', 'json']) {
  test(`recognizes a ${shape} verification response and waits for the original likes API without committing probe pages or auto-resuming`, async () => {
    const { accountId } = await prepareQueue(2)
    await app.evaluate((_electron, shape) => {
      ;(globalThis as any).__mylikeChallengeResponse = shape
    }, shape)
    const task = (await invoke('collectionStart', { accountId, mode: 'update' })).data
    await expect
      .poll(async () => (await invoke('snapshot')).data.collection)
      .toMatchObject({ status: 'paused', errorCode: 'VERIFICATION_REQUIRED', pages: 0, cursor: '0' })
    await expect.poll(async () => (await invoke('snapshot')).data.authentication?.kind).toBe('verification')
    const requests = () =>
      app.evaluate(
        () =>
          ((globalThis as any).__mylikeTestCalls as string[]).filter((url) =>
            url.includes('/aweme/favorite/')
          ).length
      )
    await page.getByRole('button', { name: '连接与任务', exact: true }).click()
    let card = page.getByRole('region', { name: '自动采集任务', exact: true })
    await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
    const before = await requests()
    await expect.poll(requests).toBeGreaterThan(before)
    expect((await invoke('snapshot')).data.accessChecks).toEqual([])
    await expect(card.getByRole('button', { name: '向下采集', exact: true })).toBeVisible()
    expect((await invoke('snapshot')).data.engine.status).toBe('visible')
    expect((await invoke('snapshot')).data.collection.pages).toBe(0)
    if (shape === 'json') {
      // Restart loses the transient failed target, but a fresh successful identity
      // and page check must still let the user retry the persisted task manually.
      await app.close()
      await launch()
      await installPlatform(accountId)
      await page.getByRole('button', { name: '连接与任务', exact: true }).click()
      card = page.getByRole('region', { name: '自动采集任务', exact: true })
      await expect(page.locator('.connection-avatar')).toHaveClass(/health-uncertain/)
      await invoke('probe', { accountId })
    } else {
      await app.evaluate(() => {
        ;(globalThis as any).__mylikeChallengeResponse = null
      })
    }
    // Manual login checks do not create an authentication polling session.
    // Wait for completed access evidence, never the already-null session alone.
    await expect
      .poll(async () => (await invoke('snapshot')).data)
      .toMatchObject({
        authentication: null,
        engine: { status: 'ready' },
        accessChecks: expect.arrayContaining([expect.objectContaining({ accountId, operation: 'self' })]),
        collection: {
          id: task.id,
          status: 'paused',
          pages: 0,
          cursor: '0',
          errorCode: 'VERIFICATION_REQUIRED'
        }
      })
    await expect(card.getByRole('button', { name: '向下采集', exact: true })).toBeVisible()
    expect((await invoke('query', { accountId })).data.total).toBe(2)
    const checks = (await invoke('snapshot')).data.accessChecks
    expect(checks).toEqual(
      expect.arrayContaining([expect.objectContaining({ accountId, operation: 'self' })])
    )
    if (shape === 'html')
      expect(checks).toEqual(
        expect.arrayContaining([expect.objectContaining({ accountId, operation: 'likes' })])
      )
    else expect(checks.some((item: any) => item.operation === 'likes')).toBe(false)
    await expect(card.getByRole('button', { name: '向下采集', exact: true })).toBeEnabled()
    await card.getByRole('button', { name: '向下采集', exact: true }).click()
    await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
    if (shape === 'html') {
      await app.evaluate(() => {
        ;(globalThis as any).__mylikeChallengeResponse = 'html'
      })
      await invoke('collectionStart', { accountId, mode: 'update' })
      await expect
        .poll(async () => (await invoke('snapshot')).data.collection)
        .toMatchObject({ status: 'paused', errorCode: 'VERIFICATION_REQUIRED' })
      expect((await invoke('snapshot')).data.accessChecks).toEqual([])
      await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
    }
  })
}

test('detects an in-page slider during a pending SDK read and stops verification without reopening or auto-resuming', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = '0'
  })
  const task = (await invoke('collectionStart', { accountId, mode: 'update' })).data
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleaseLikes))
    .toBe('function')
  await remoteChallenge(accountId, 'visible')
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ status: 'paused', errorCode: 'VERIFICATION_REQUIRED', pages: 0 })
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('visible')
  expect((await invoke('collectionControl', { accountId, taskId: task.id, action: 'stop' })).ok).toBe(true)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = null
    ;(globalThis as any).__mylikeReleaseLikes()
  })
  await page.waitForTimeout(2800)
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'ready' },
    authentication: null,
    collection: { status: 'stopped', pages: 0, cursor: '0' }
  })
})

test('abandons verification on manual close without reopening or resuming when the challenge clears', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeChallengeResponse = 'json'
  })
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('visible')
  await closeRemoteWindow(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeChallengeResponse = null
  })
  await page.waitForTimeout(6000)
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'ready' },
    authentication: null,
    collection: { status: 'paused', pages: 0 }
  })
})

test('discards a late login probe after closing the window and keeps a different account isolated', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeSlowFirstIdentity = true
    ;(globalThis as any).__identityDelayMs = 6000
  })
  await invoke('login', { accountId })
  await expect
    .poll(() =>
      app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/profile/self/'))
      )
    )
    .toBe(true)
  await closeRemoteWindow(accountId)
  await expect.poll(async () => (await invoke('snapshot')).data.busy).toBe(false)
  const other = (await invoke('createAccount', { name: '另一个账号' })).data
  expect((await invoke('snapshot')).data).toMatchObject({ activeAccountId: other.id, authentication: null })
  expect(
    (await invoke('snapshot')).data.accounts.find((account: any) => account.id === accountId).remoteId
  ).toBeNull()
})

test('keeps the original binding and login window when the logged-in identity differs', async () => {
  const { accountId } = await prepareQueue(1)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeOtherIdentity = true
  })
  await invoke('login', { accountId })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication?.status).toBe('failed')
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'visible' },
    accounts: [{ remoteId: 'MS4wLjAB_fixture_identity_1' }]
  })
  await closeRemoteWindow(accountId)
})

test('bounds empty-response recovery to three reads and one rebuild, preserving the cursor without a false popup', async () => {
  test.setTimeout(testTimeout(120000))
  const { accountId } = await prepareQueue(1)
  const count = () =>
    app.evaluate(
      () =>
        ((globalThis as any).__mylikeTestCalls as string[]).filter((url) => url.includes('/aweme/favorite/'))
          .length
    )
  const before = await count()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeChallengeResponse = 'empty'
  })
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 90000 })
    .toBe('paused')
  expect(await count()).toBe(before + 3)
  expect((await invoke('snapshot')).data).toMatchObject({
    authentication: null,
    engine: { status: 'ready' },
    collection: { pages: 0, cursor: '0', errorCode: 'NO_AVAILABLE_ITEMS' }
  })
})

test('checks the failed folders API instead of accepting healthy identity or favorites and leaves probe results uncommitted', async () => {
  const { accountId } = await prepareQueue(1)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteChallengeFolder = true
  })
  await invoke('favoritesStart', { accountId })
  await expect.poll(async () => (await invoke('snapshot')).data.favorites?.status).toBe('paused')
  const before = (await invoke('snapshot')).data.favorites
  expect(before.errorCode).toBe('VERIFICATION_REQUIRED')
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  const card = page.getByRole('region', { name: '收藏同步', exact: true })
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
  await expect
    .poll(() =>
      app.evaluate(
        () =>
          ((globalThis as any).__favoriteRequests as any[]).filter((row) =>
            row.path.includes('/collects/list/')
          ).length
      )
    )
    .toBeGreaterThan(1)
  expect((await invoke('snapshot')).data.engine.status).toBe('visible')
  expect((await invoke('snapshot')).data.accessChecks).toEqual([])
  await expect(card.getByRole('button', { name: '向下采集', exact: true })).toBeVisible()
  expect((await invoke('favoriteFolders', { accountId })).data).toEqual([])
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteChallengeFolder = false
  })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data.favorites).toMatchObject({
    status: 'paused',
    pages: before.pages,
    cursor: before.cursor
  })
  expect((await invoke('favoriteFolders', { accountId })).data).toEqual([])
  expect((await invoke('snapshot')).data.accessChecks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ accountId, operation: 'self' }),
      expect.objectContaining({ accountId, operation: 'folders' })
    ])
  )
  await expect(card.getByRole('button', { name: '向下采集', exact: true })).toBeEnabled()
  await card.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites?.status, { timeout: 30000 })
    .toBe('completed')
})

test('keeps an already-sent unlike alive through a visible slider and preserves its definite success without sending another write', async () => {
  const { accountId, ids } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldUnlike = true
  })
  await invoke('unlikeStart', { accountId, workIds: ids, mode: 'batch' })
  await expect.poll(() => app.evaluate(() => (globalThis as any).__mylikeUnlikeCount)).toBe(1)
  await remoteChallenge(accountId, 'visible')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication?.kind).toBe('verification')
  expect((await invoke('snapshot')).data.unlike).toMatchObject({ status: 'running', success: 0, unknown: 0 })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldUnlike = false
    ;(globalThis as any).__mylikeReleaseUnlike()
  })
  await expect.poll(async () => (await invoke('snapshot')).data.unlike?.status).toBe('paused')
  expect((await invoke('snapshot')).data.unlike).toMatchObject({ success: 1, unknown: 0 })
  expect(await app.evaluate(() => (globalThis as any).__mylikeUnlikeCount)).toBe(1)
  await remoteChallenge(accountId, 'none')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data.unlike).toMatchObject({ status: 'paused', success: 1, unknown: 0 })
})

test('searches favorite folders from the playback picker', async () => {
  const { accountId } = await prepareQueue(1)
  await invoke('favoriteFolderCreateLocal', { accountId, title: '旅行', private: false })
  await invoke('favoriteFolderCreateLocal', { accountId, title: '音乐', private: false })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.getByRole('button', { name: '收藏当前作品', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await dialog.getByRole('button', { name: '搜索收藏夹', exact: true }).click()
  const folderSearch = dialog.getByRole('searchbox', { name: '搜索收藏夹名称', exact: true })
  await folderSearch.fill('音乐')
  await expect(dialog.getByRole('checkbox', { name: '音乐', exact: true })).toBeVisible()
  await expect(dialog.getByRole('checkbox', { name: '旅行', exact: true })).toHaveCount(0)
  await folderSearch.fill('不存在')
  await expect(dialog.getByRole('status')).toHaveText('没有找到匹配的收藏夹。')
  await dialog.getByRole('button', { name: '清空收藏夹搜索', exact: true }).click()
  await expect(dialog.getByRole('checkbox', { name: '音乐', exact: true })).toBeVisible()
  await expect(dialog.getByRole('checkbox', { name: '旅行', exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '关闭收藏夹选择', exact: true }).click()
})

test('adds an uncollected work to the default favorites list from the picker', async () => {
  const { accountId } = await prepareQueue(1)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await pauseAtStart()
  const work = (await invoke('snapshot')).data.playback.work
  await page.getByRole('button', { name: '收藏当前作品', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  const defaultRow = dialog.getByRole('checkbox', { name: '默认收藏列表', exact: true })
  await expect(defaultRow).not.toBeChecked()
  await expect(defaultRow).toBeEnabled()
  await defaultRow.check()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.favorite-control')).toHaveAttribute('aria-pressed', 'true')
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(true)
})

test('keeps the playback folder order stable while checking folders', async () => {
  const { accountId } = await prepareQueue(1)
  const travel = (await invoke('favoriteFolderCreateLocal', { accountId, title: '旅行', private: false }))
    .data
  const music = (await invoke('favoriteFolderCreateLocal', { accountId, title: '音乐', private: false })).data
  await page.evaluate(
    ({ accountId, folderId }) =>
      localStorage.setItem(
        `mylike:favoriteFolderVisits:${accountId}`,
        JSON.stringify({ [folderId]: Date.now() })
      ),
    { accountId, folderId: music.id }
  )
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.getByRole('button', { name: '收藏当前作品', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  const rows = dialog.locator('.favorite-folder-row:not(.favorite-default)')
  await expect(rows.first()).toContainText('音乐')
  await dialog.getByRole('checkbox', { name: '旅行', exact: true }).check()
  // Checking a folder must not record a visit or re-sort the list mid-dialog.
  await expect(rows.first()).toContainText('音乐')
  await expect(rows.nth(1)).toContainText(travel.title)
  await dialog.getByRole('button', { name: '关闭收藏夹选择', exact: true }).click()
})

test('adds liked work to multiple favorite folders through the page SDK and preserves fullscreen', async ({}, info) => {
  const { accountId } = await prepareQueue(3)
  await invoke('appPreferences', { preferences: { syncFavoritesToCloud: true } })
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
    ;(globalThis as any).__favoriteEmptyFolderItems = true
  })
  expect((await invoke('favoritesStart', { accountId, stage: 'folders' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites?.status, { timeout: 30000 })
    .toBe('completed')
  await app.evaluate(() => {
    delete (globalThis as any).__favoriteEmptyFolderItems
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  const current = (await invoke('snapshot')).data.playback as QueueState
  await page.keyboard.press('f')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  const star = page.getByRole('button', { name: '收藏当前作品', exact: true })
  await star.click()
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await expect(dialog.getByRole('checkbox', { name: '默认收藏列表', exact: true })).not.toBeChecked()
  await expect(dialog.getByRole('checkbox', { name: '默认收藏列表', exact: true })).toBeEnabled()
  await dialog.getByRole('checkbox', { name: '旅行', exact: true }).check()
  await dialog.getByRole('checkbox', { name: '音乐', exact: true }).check()
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites ?? [])).toEqual([])
  await page.keyboard.press('ArrowDown')
  expect((await invoke('snapshot')).data.playback.work.id).toBe(current.work.id)
  await screenshot(info.outputPath('favorite-picker-fullscreen.png'))
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.favorite-control')).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  const writes = await app.evaluate(() => (globalThis as any).__favoriteWrites)
  expect(writes.map((write: any) => write.operation)).toEqual([
    'favoriteAdd',
    'favoriteFolderAdd',
    'favoriteFolderAdd'
  ])
  expect(
    writes.every((write: any) => write.method === 'POST' && write.params._fixture_sdk === 'page-main-world')
  ).toBe(true)
  expect(writes[0].body).toMatchObject({ action: '1', aweme_id: current.work.id })
  await page.getByRole('button', { name: '取消当前收藏', exact: true }).click({ button: 'right' })
  const editDialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  const defaultFolder = editDialog.getByRole('checkbox', { name: '默认收藏列表', exact: true })
  await expect(defaultFolder).toBeChecked()
  await expect(defaultFolder).toBeEnabled()
  // Unchecking the default list and saving hands off to the uncollect confirm.
  await defaultFolder.uncheck()
  await editDialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(editDialog).toHaveCount(0)
  const uncollectConfirm = page.getByRole('dialog', { name: '取消抖音收藏', exact: true })
  await expect(uncollectConfirm).toContainText('所有收藏夹')
  await uncollectConfirm.getByRole('button', { name: '取消', exact: true }).click()
  await expect(uncollectConfirm).toHaveCount(0)
  await page.getByRole('button', { name: '取消当前收藏', exact: true }).click({ button: 'right' })
  const musicFolder = editDialog.getByRole('checkbox', { name: '音乐', exact: true })
  await expect(musicFolder).toBeChecked()
  await expect(musicFolder).toBeEnabled()
  await musicFolder.uncheck()
  await editDialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(editDialog).toHaveCount(0)
  expect(
    await app.evaluate(() => (globalThis as any).__favoriteWrites.map((write: any) => write.operation))
  ).toEqual(['favoriteAdd', 'favoriteFolderAdd', 'favoriteFolderAdd', 'favoriteFolderRemove'])
  expect((await invoke('favoriteStatus', { accountId, workId: current.work.id })).data.collected).toBe(true)
  expect((await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.total).toBe(0)
  expect(
    (
      await invoke('query', {
        accountId,
        source: 'favorites',
        folderId: '9007199254740993999'
      })
    ).data.items.map((item: any) => item.id)
  ).toEqual([current.work.id])
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(3)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await chooseOption('收藏夹筛选', '旅行 · 1')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await expect(page.getByRole('button', { name: '收藏当前作品', exact: true })).toHaveCount(0)
})

test('keeps a favorite local while cloud writeback is disabled and pushes it on writeback', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  const current = (await invoke('snapshot')).data.playback as QueueState
  await page.getByRole('button', { name: '收藏当前作品', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await expect(dialog.getByRole('note')).toContainText('云端写回已关闭')
  await dialog.getByRole('checkbox', { name: '音乐', exact: true }).check()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.favorite-control')).toHaveAttribute('aria-pressed', 'true')
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites ?? [])).toEqual([])
  expect((await invoke('favoriteStatus', { accountId, workId: current.work.id })).data.collected).toBe(true)
  expect(
    (await invoke('favoriteFolders', { accountId })).data.find((folder: any) => folder.id === '8').localCount
  ).toBe(1)
  expect((await invoke('snapshot')).data.favoriteWritePending).toBe(2)

  await invoke('appPreferences', { preferences: { syncFavoritesToCloud: true } })
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: /写回云端/ }).click()
  const writeback = page.getByRole('dialog', { name: '选择写回范围' })
  await writeback.getByRole('button', { name: '全选', exact: true }).click()
  await writeback.getByRole('button', { name: /写回所选范围/ }).click()
  await expect(writeback).toHaveCount(0)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favoriteWritePending, { timeout: 30000 })
    .toBe(0)
  expect(
    await app.evaluate(() => (globalThis as any).__favoriteWrites.map((write: any) => write.operation))
  ).toEqual(['favoriteAdd', 'favoriteFolderAdd'])
  expect((await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.total).toBe(1)
})

test('creates private favorite folders, protects modal inputs and persists a custom favorite shortcut', async ({}, info) => {
  const { accountId } = await prepareQueue(2)
  await invoke('appPreferences', { preferences: { syncFavoritesToCloud: true } })
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
  })
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: { ...preferences, shortcuts: { ...preferences.shortcuts, favorite: 'KeyB' } }
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  const work = (await invoke('snapshot')).data.playback.work
  await expect(page.getByRole('button', { name: '收藏当前作品', exact: true })).toHaveAttribute('title', /B/)
  await page.keyboard.press('b')
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await dialog.getByRole('button', { name: '新建', exact: true }).click()
  await dialog.getByRole('textbox', { name: '收藏夹名称', exact: true }).fill('尚未创建')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await dialog.getByRole('button', { name: '取消新建收藏夹', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: '收藏夹名称', exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeEnabled()
  await dialog.getByRole('button', { name: '新建', exact: true }).click()
  await dialog.getByRole('textbox', { name: '收藏夹名称', exact: true }).fill('新收藏夹')
  await page.keyboard.type('sq')
  expect((await invoke('snapshot')).data.playback.work.id).toBe(work.id)
  await expect(dialog.getByRole('checkbox', { name: '设为私密', exact: true })).toBeChecked()
  await screenshot(info.outputPath('favorite-create-folder.png'))
  await dialog.getByRole('button', { name: '创建', exact: true }).click()
  await expect(dialog.getByRole('checkbox', { name: '新收藏夹sq', exact: true })).toBeChecked()
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(false)
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  const folder = (await invoke('favoriteFolders', { accountId })).data.find(
    (entry: any) => entry.title === '新收藏夹sq'
  )
  // Creating a folder from the video dialog is a real cloud collection: it is
  // created on the platform first and then linked locally, so it is not local-only.
  expect(folder).toMatchObject({ localOnly: false, localCount: 1, private: true })
  expect((await invoke('query', { accountId, source: 'favorites', folderId: folder.id })).data.total).toBe(1)
  expect(
    (await app.evaluate(() => (globalThis as any).__favoriteWrites ?? [])).map(
      (write: any) => write.operation
    )
  ).toEqual(['favoriteFolderCreate', 'favoriteAdd', 'favoriteFolderAdd'])
  await invoke('appPreferences', { preferences: { syncFavoritesToCloud: true } })
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: /写回云端/ }).click()
  const writeback = page.getByRole('dialog', { name: '选择写回范围' })
  // The folder was created in the cloud and the work was written there directly,
  // so there is nothing pending for the write-back dialog to offer.
  await expect(writeback).toContainText('本地与云端收藏夹内容一致')
  await expect(writeback.getByRole('button', { name: '全选', exact: true })).toBeDisabled()
  await writeback.getByRole('button', { name: '关闭写回范围', exact: true }).click()
  await expect(writeback).toBeHidden()
  expect((await invoke('snapshot')).data.favoriteWritePending).toBe(0)
  const writes = await app.evaluate(() => (globalThis as any).__favoriteWrites)
  const creates = writes.filter((write: any) => write.operation === 'favoriteFolderCreate')
  expect(creates).toHaveLength(1)
  expect(creates[0]).toMatchObject({
    operation: 'favoriteFolderCreate',
    params: { secret: '1', action: '1', version_code: '230000', collects_name: '新收藏夹sq' }
  })
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '快捷键', exact: true }).click()
  await expect(
    page.getByRole('combobox', { name: '收藏 / 取消收藏（当前作品）快捷键', exact: true })
  ).toHaveText('B')
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.playbackPreferences.shortcuts.favorite).toBe('KeyB')
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(true)
})

test('keeps confirmed favorite progress after an empty write response and requires fresh reads instead of automatic retries', async () => {
  const { accountId } = await prepareQueue(2)
  await invoke('appPreferences', { preferences: { syncFavoritesToCloud: true } })
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
    ;(globalThis as any).__favoriteWriteFailure = 'favoriteFolderAdd'
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  const work = (await invoke('snapshot')).data.playback.work
  await page.keyboard.press('s')
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await dialog.getByRole('checkbox', { name: '音乐', exact: true }).check()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('暂时无法确认此次收藏的完整结果')
  await expect(dialog.getByRole('alert')).toContainText('未自动重发')
  await expect(dialog.getByRole('alert')).toContainText('请重新读取后确认，已确认的结果会保留')
  await expect(dialog.getByRole('alert')).not.toContainText('获取到更多内容')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(true)
  expect((await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.total).toBe(0)
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites.length)).toBe(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFailure = ''
  })
  await dialog.getByRole('button', { name: '重新读取', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeEnabled()
  expect(
    await app.evaluate(() => (globalThis as any).__favoriteWrites.map((write: any) => write.operation))
  ).toEqual(['favoriteAdd', 'favoriteFolderAdd'])
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(true)
  expect((await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.total).toBe(0)
  await dialog.getByRole('checkbox', { name: '音乐', exact: true }).check()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect((await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.total).toBe(1)
  expect(
    await app.evaluate(() => (globalThis as any).__favoriteWrites.map((write: any) => write.operation))
  ).toEqual(['favoriteAdd', 'favoriteFolderAdd', 'favoriteFolderAdd'])
})

test('preserves an already sent favorite when a slider appears and never uses writes as recovery probes', async () => {
  const { accountId } = await prepareQueue(2)
  await invoke('appPreferences', { preferences: { syncFavoritesToCloud: true } })
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
    ;(globalThis as any).__favoriteWriteHold = 'favoriteAdd'
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  const work = (await invoke('snapshot')).data.playback.work
  await page.keyboard.press('s')
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__releaseFavoriteWrite))
    .toBe('function')
  await remoteChallenge(accountId, 'visible')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication?.kind).toBe('verification')
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteHold = ''
    ;(globalThis as any).__releaseFavoriteWrite()
  })
  await expect(dialog).toHaveCount(0)
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(true)
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites.length)).toBe(1)
  await remoteChallenge(accountId, 'none')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites.length)).toBe(1)
})

test('waits for the current favorite write on close, skips remaining folders and keeps the confirmed result after restart', async () => {
  const { accountId } = await prepareQueue(2)
  await invoke('appPreferences', { preferences: { syncFavoritesToCloud: true } })
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
    ;(globalThis as any).__favoriteWriteHold = 'favoriteAdd'
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  const work = (await invoke('snapshot')).data.playback.work
  await page.keyboard.press('s')
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await dialog.getByRole('checkbox', { name: '音乐', exact: true }).check()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__releaseFavoriteWrite))
    .toBe('function')
  await app.evaluate(() => {
    setTimeout(() => {
      ;(globalThis as any).__favoriteWriteHold = ''
      ;(globalThis as any).__releaseFavoriteWrite()
    }, 1000)
  })
  await app.close()
  await launch()
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(true)
  expect((await invoke('favoriteFolders', { accountId })).data).toEqual([])
})

test('finishes empty favorite folders with null or omitted terminal arrays after repeated end confirmation', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(3)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteNullTerminals = true
  })
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 60000 })
    .toMatchObject({ status: 'completed', foldersDone: 3, foldersTotal: 3 })
  const requests = await app.evaluate(() => (globalThis as any).__favoriteRequests)
  for (const id of ['8', '9']) {
    expect(requests.filter((request: any) => request.folderId === id)).toHaveLength(2)
    expect((await invoke('query', { accountId, source: 'favorites', folderId: id })).data.total).toBe(0)
  }
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events.some((event: any) => event.code === 'INVALID_RESPONSE')).toBe(false)
  expect(
    events.filter((event: any) => event.code === 'END_CONFIRMED' && event.operation === 'favorites')
  ).toHaveLength(1)
  expect(
    events.some(
      (event: any) => event.code === 'END_CONFIRMED' && ['folders', 'folderItems'].includes(event.operation)
    )
  ).toBe(false)
})

for (const kind of ['video', 'live'] as const) {
  test(`keeps ${kind} clean screen free of controls and restores the same frame by keyboard across zoom and prepared playback`, async ({}, info) => {
    test.setTimeout(testTimeout(120000))
    await prepareQueue(3, kind === 'live')
    writeFileSync(
      info.outputPath('graphics.json'),
      JSON.stringify(
        await app.evaluate(({ app }) => ({
          hardwareAcceleration: app.isHardwareAccelerationEnabled(),
          directCompositionDisabled: app.commandLine.hasSwitch('disable-direct-composition'),
          featureStatus: app.getGPUFeatureStatus()
        })),
        null,
        2
      )
    )
    const preferences = (await invoke('snapshot')).data.playbackPreferences
    await invoke('playbackPreferences', {
      preferences: { ...preferences, continuous: false }
    })
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((win) =>
        win.webContents.getURL().startsWith('mylike://ui/')
      )!
      win.setSize(1340, 900)
      win.showInactive()
    })
    await page.getByRole('button', { name: '顺序播放', exact: true }).click()
    await readyVideo(0)
    const media = page.locator('video')
    // RPC preference changes reach the renderer asynchronously. Pause through
    // the actual player before comparing pixels from a supposedly fixed frame.
    const pause = page.getByRole('button', { name: '暂停播放', exact: true })
    if (await pause.isVisible()) await pause.click()
    await expect(page.getByRole('button', { name: '开始播放', exact: true })).toBeVisible()
    await expect.poll(() => media.evaluate((node) => (node as HTMLVideoElement).paused)).toBe(true)
    const bounds = () =>
      page.evaluate(() => {
        const video = document.querySelector('video')!.getBoundingClientRect()
        const stage = document.querySelector('.stage')!.getBoundingClientRect()
        // Zoom and compositor rounding can shift geometry by a fraction of a CSS
        // pixel; compare whole pixels so "same frame restored" is not flaky.
        const round = (value: number) => Math.round(value)
        return {
          x: round(video.x),
          y: round(video.y),
          width: round(video.width),
          height: round(video.height),
          stage: {
            x: round(stage.x),
            y: round(stage.y),
            width: round(stage.width),
            height: round(stage.height)
          }
        }
      })
    for (const zoom of [1, 1.25, 1.5]) {
      await app.evaluate(
        ({ BrowserWindow }, zoom) =>
          BrowserWindow.getAllWindows()
            .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
            .webContents.setZoomFactor(zoom),
        zoom
      )
      await seekVideo(0.8)
      await expect.poll(() => media.evaluate((video) => (video as HTMLVideoElement).seeking)).toBe(false)
      expect(await media.evaluate((node) => (node as HTMLVideoElement).paused)).toBe(true)
      const pausedTime = await media.evaluate((node) => (node as HTMLVideoElement).currentTime)
      const original = await bounds()
      const element = await media.elementHandle()
      await page.mouse.move(0, 0)
      await page.evaluate(() => (document.activeElement as HTMLElement)?.blur())
      const before = await page
        .locator('.stage')
        .screenshot({ path: info.outputPath(`${kind}-${zoom}-before.png`) })
      await page.keyboard.press('h')
      await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(
        0
      )
      await expect(page.locator('[popover]:popover-open')).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect.poll(bounds).toEqual(original)
      expect(await media.evaluate((node) => (node as HTMLVideoElement).paused)).toBe(true)
      expect(await media.evaluate((node) => (node as HTMLVideoElement).currentTime)).toBeCloseTo(
        pausedTime,
        3
      )
      expect(
        await element!.evaluate((video) => video.isConnected && video === document.querySelector('video'))
      ).toBe(true)
      await page.mouse.move(0, 0)
      await page.evaluate(() => (document.activeElement as HTMLElement)?.blur())
      const after = await page
        .locator('.stage')
        .screenshot({ path: info.outputPath(`${kind}-${zoom}-after.png`) })
      expect(
        changedPixels(before, after),
        'Paused media must retain its painted geometry, allowing tiny compositor rounding differences'
      ).toBeLessThan(0.001)
      await element?.dispose()
    }
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
        .webContents.setZoomFactor(1)
    )
    await page.getByRole('button', { name: '开始播放', exact: true }).click()
    await page.keyboard.press('f')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await expect
      .poll(async () => {
        const box = await bounds()
        return Math.abs(box.width - box.stage.width) < 1 && Math.abs(box.height - box.stage.height) < 1
      })
      .toBe(true)
    const fullscreenBounds = await bounds()
    await page.keyboard.press('h')
    await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(0)
    await page.keyboard.press('f')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
    await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(0)
    await page.keyboard.press('f')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect.poll(bounds).toEqual(fullscreenBounds)
    await expect.poll(() => media.evaluate((video) => (video as HTMLVideoElement).paused)).toBe(false)
    await page.getByRole('button', { name: '暂停播放', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
    if (kind === 'video') {
      await expect
        .poll(() => app.evaluate(() => (globalThis as any).__mediaRequests?.length ?? 0))
        .toBeGreaterThan(1)
      await page.getByRole('button', { name: '下一条', exact: true }).click()
      await readyVideo(1)
      await expect(page.locator('.prepared-video')).toBeVisible()
      for (const zoom of [1, 1.25, 1.5]) {
        await app.evaluate(
          ({ BrowserWindow }, zoom) =>
            BrowserWindow.getAllWindows()
              .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
              .webContents.setZoomFactor(zoom),
          zoom
        )
        await expect
          .poll(async () => {
            const b = await bounds()
            return Math.abs(b.width - b.stage.width) < 1 && Math.abs(b.height - b.stage.height) < 1
          })
          .toBe(true)
        const original = await bounds()
        const node = await media.elementHandle()
        for (let round = 0; round < 4; round++) {
          await page.keyboard.press('h')
          await page.keyboard.press('Escape')
          await expect.poll(bounds).toEqual(original)
          expect(await node!.evaluate((video) => video === document.querySelector('video'))).toBe(true)
        }
        await node?.dispose()
        await screenshot(info.outputPath('prepared-clean-' + zoom + '.png'))
      }
    }
  })
}

async function prepareCollectedQueue(count = 3) {
  const fixture = await prepareQueue(count)
  await app.evaluate((_electron, ids) => {
    ;(globalThis as any).__favoriteWriteFixture = true
    // Local saves defer cloud writes; the fixture still has to report these works
    // as collected so bulk uncollect exercises the real removal path.
    ;(globalThis as any).__favoriteCollectedWorks = [...ids]
  }, fixture.ids)
  // Local editors read the synced folder list; seed it from the fixture cloud so
  // the folder ids saved below exist locally. Folder items stay empty so this
  // seed sync does not add extra favorites or memberships.
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteEmptyFolderItems = true
  })
  expect((await invoke('favoritesStart', { accountId: fixture.accountId, stage: 'folders' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites?.status, { timeout: 15000 })
    .toBe('completed')
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteEmptyFolderItems = false
  })
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  for (let index = 0; index < count; index++) {
    await readyVideo(index)
    const queue = (await invoke('snapshot')).data.playback as QueueState
    const editor = await invoke('favoriteEditor', {
      accountId: fixture.accountId,
      queueId: queue.queueId,
      revision: queue.revision,
      workId: queue.work.id
    })
    expect(editor.ok).toBe(true)
    expect(
      (
        await invoke('favoriteSave', {
          accountId: fixture.accountId,
          token: editor.data.token,
          folderIds: ['8', '9007199254740993999']
        })
      ).ok
    ).toBe(true)
    if (index + 1 < count) await page.getByRole('button', { name: '下一条', exact: true }).click()
  }
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText(`${count} 条内容`)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWrites = []
  })
  return fixture
}

test('uncollects current favorite with star and shortcut in fullscreen, synchronizes every folder and preserves likes', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareCollectedQueue(2)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo(0)
  const current = (await invoke('snapshot')).data.playback as QueueState
  await page.keyboard.press('f')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  const star = page.getByRole('button', { name: '取消当前收藏', exact: true })
  await expect(star).toHaveAttribute('aria-pressed', 'true')
  await star.click()
  const confirm = page.getByRole('dialog', { name: '取消抖音收藏', exact: true })
  await expect(confirm).toContainText('所有收藏夹')
  await confirm.getByRole('button', { name: '取消', exact: true }).click()
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites)).toEqual([])
  await page.keyboard.press('s')
  await expect(confirm).toBeVisible()
  await screenshot(info.outputPath('uncollect-fullscreen-confirm.png'))
  await confirm.getByRole('button', { name: '确认取消抖音收藏', exact: true }).click()
  await expect(confirm).toHaveCount(0)
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike)
    .toMatchObject({ source: 'favorites', success: 1, unknown: 0, status: 'completed' })
  expect((await invoke('favoriteStatus', { accountId, workId: current.work.id })).data.collected).toBe(false)
  // Re-enter the item to refresh the favorite control from the stored state.
  await page.keyboard.press('ArrowDown')
  await readyVideo(1)
  await page.keyboard.press('ArrowUp')
  await readyVideo(0)
  const uncollectedStar = page.getByRole('button', { name: '收藏当前作品', exact: true })
  await expect(uncollectedStar).toBeDisabled()
  await expect(uncollectedStar).toHaveAttribute('aria-pressed', 'false')
  expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  expect((await invoke('snapshot')).data.playback.work.id).toBe(current.work.id)
  const writes = await app.evaluate(() => (globalThis as any).__favoriteWrites)
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({
    operation: 'favoriteRemove',
    method: 'POST',
    body: { action: '0', aweme_id: current.work.id },
    params: { _fixture_sdk: 'page-main-world' }
  })
  for (const folderId of ['8', '9007199254740993999'])
    expect((await invoke('query', { accountId, source: 'favorites', folderId })).data.total).toBe(1)
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(2)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
})

test('bulk uncollects the fixed favorites selection from a folder and persists results across restart', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareCollectedQueue(3)
  await chooseOption('收藏夹筛选', '旅行 · 3')
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '选择全部筛选结果', exact: true }).click()
  await expect(page.getByLabel('批量操作')).toContainText('已选 3 条')
  await expect(page.getByRole('button', { name: '删除本地条目', exact: true })).toHaveCount(0)
  // A selected favorites queue must retain its source, rather than become a likes queue.
  await page.getByRole('button', { name: '播放所选', exact: true }).click()
  await readyVideo(0)
  expect((await invoke('snapshot')).data.playback.source).toBe('favorites')
  await expect(page.getByRole('button', { name: '取消当前收藏', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '取消抖音收藏', exact: true }).click()
  const confirm = page.getByRole('dialog', { name: '取消抖音收藏', exact: true })
  await expect(confirm).toContainText('3 条作品')
  await confirm.getByRole('button', { name: '确认取消抖音收藏', exact: true }).click()
  await expect(page.getByRole('region', { name: '取消收藏任务', exact: true })).toBeVisible()
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike, { timeout: 15000 })
    .toMatchObject({ source: 'favorites', success: 3, status: 'completed' })
  await screenshot(info.outputPath('bulk-uncollect-complete.png'))
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(0)
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(3)
  expect(
    (await invoke('favoriteFolders', { accountId })).data.every((folder: any) => folder.localCount === 0)
  ).toBe(true)
  const writes = await app.evaluate(() => (globalThis as any).__favoriteWrites)
  expect(writes).toHaveLength(3)
  expect(
    writes.every((write: any) => write.operation === 'favoriteRemove' && write.body.action === '0')
  ).toBe(true)
  await terminateApp(app, profile)
  await launch()
  expect((await invoke('snapshot')).data.unlike).toMatchObject({
    source: 'favorites',
    success: 3,
    status: 'completed'
  })
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(0)
})

test('moves the selected works from one favorites folder to another', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareCollectedQueue(3)
  await chooseOption('收藏夹筛选', '旅行 · 3')
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '选择全部筛选结果', exact: true }).click()
  await expect(page.getByLabel('批量操作')).toContainText('已选 3 条')
  await page.getByRole('button', { name: '移动到其他收藏夹', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '移动到其他收藏夹', exact: true })
  await expect(dialog).toContainText('3 条作品')
  await expect(dialog.getByText('已含全部 3 条', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('checkbox', { name: '从 旅行', exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('checkbox', { name: '从 音乐', exact: true })).toBeEnabled()
  await expect(dialog.getByRole('checkbox', { name: '从 音乐', exact: true })).toBeChecked()
  // The move dialog shares the playback/add picker controls: search and create
  // a folder without leaving the batch flow.
  await dialog.getByRole('button', { name: '搜索收藏夹', exact: true }).click()
  const search = dialog.getByRole('searchbox', { name: '搜索收藏夹名称', exact: true })
  await search.fill('不存在的收藏夹')
  await expect(dialog.getByText('没有找到匹配的收藏夹。', { exact: true })).toBeVisible()
  await search.fill('')
  await dialog.getByRole('button', { name: '关闭收藏夹搜索', exact: true }).click()
  await dialog.getByRole('button', { name: '新建', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: '新收藏夹名称', exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '取消新建收藏夹', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: '新收藏夹名称', exact: true })).toHaveCount(0)
  await dialog.getByRole('button', { name: '更新 3 条作品的收藏夹', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByLabel('批量操作')).toHaveCount(0)
  expect(
    (await invoke('query', { accountId, source: 'favorites', folderId: '9007199254740993999' })).data.total
  ).toBe(0)
  expect((await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.total).toBe(3)
  expect(
    (await invoke('favoriteFolders', { accountId })).data.map((folder: any) => folder.localCount).sort()
  ).toEqual([0, 3])
  // Cloud writeback is off by default, so the move stays local.
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites ?? [])).toEqual([])
})

test('unchecks an existing folder to remove the video from it', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareCollectedQueue(1)
  await chooseOption('收藏夹筛选', '旅行 · 1')
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '选择全部筛选结果', exact: true }).click()
  await page.getByRole('button', { name: '移动到其他收藏夹', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: '移动到其他收藏夹', exact: true })
  const existingFolder = dialog.getByRole('checkbox', { name: '从 音乐', exact: true })
  await expect(existingFolder).toBeChecked()
  await existingFolder.uncheck()
  await dialog.getByRole('button', { name: '更新 1 条作品的收藏夹', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect((await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.total).toBe(0)
})

test('pauses bulk uncollect on an unknown response and verifies read-only before continuing only unsent items', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareCollectedQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFailure = 'favoriteRemove'
  })
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '选择全部筛选结果', exact: true }).click()
  await page.getByRole('button', { name: '取消抖音收藏', exact: true }).click()
  await page.getByRole('button', { name: '确认取消抖音收藏', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike)
    .toMatchObject({ status: 'paused', unknown: 1, pending: 1 })
  const task = page.getByRole('region', { name: '取消收藏任务', exact: true })
  await expect(task).toContainText('有 1 条操作需要确认')
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(2)
  await task.locator('.simple-task-actions').getByRole('button', { name: '检查结果', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike)
    .toMatchObject({ unknown: 0, failed: 1, pending: 1 })
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites.length)).toBe(1)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFailure = ''
  })
  await task.getByRole('button', { name: '继续处理剩余内容', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike)
    .toMatchObject({ status: 'completed', success: 1, failed: 1, unknown: 0 })
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites.length)).toBe(2)
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(1)
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(2)
})

test('defers a malformed favorite folder, completes other folders and retries only the incomplete folder', async ({}, info) => {
  test.setTimeout(testTimeout(120000))
  await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteBrokenFolder = true
  })
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 70000 })
    .toMatchObject({ status: 'partial', foldersDone: 1, foldersDeferred: 1 })
  await expect(page.getByRole('status').filter({ hasText: '部分完成' })).toBeVisible()
  await page.getByText('未完成的收藏夹（1）', { exact: true }).click()
  await expect(page.locator('.favorite-sync-issues')).toContainText('旅行')
  await chooseOption('收藏夹筛选', '音乐 · 1')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await screenshot(info.outputPath('favorites-partial.png'))
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteBrokenFolder = false
    ;(globalThis as any).__favoriteRequests = []
  })
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 20000 })
    .toMatchObject({ status: 'completed', foldersDone: 2, foldersDeferred: 0 })
  const calls = await app.evaluate(() => (globalThis as any).__favoriteRequests)
  expect(
    calls.every(
      (call: any) => call.path.includes('/collects/video/list/') && call.folderId === '9007199254740993999'
    )
  ).toBe(true)
  await chooseOption('收藏夹筛选', '旅行 · 2')
  await expect(page.locator('.list-caption')).toContainText('2 条内容')
})

test('reports invalid favorites response shape on readonly checks without advancing or saving collection data', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteMalformedList = true
  })
  const before = (await invoke('snapshot')).data
  const result = await invoke('favoritesProbe', { accountId })
  expect(result).toMatchObject({ ok: false, error: { code: 'UPSTREAM_CHANGED' } })
  expect((await invoke('snapshot')).data.favorites).toEqual(before.favorites)
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(0)
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        operation: 'favorites',
        code: 'UPSTREAM_CHANGED',
        shape: 'aweme_list=缺失；has_more=1；status_code=0'
      })
    ])
  )
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteMalformedList = false
  })
  expect((await invoke('favoritesProbe', { accountId })).data).toMatchObject({
    stage: 'all',
    count: 2,
    hasMore: true
  })
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(0)
})

test('updates head favorites from the UI while preserving a paused folder cursor and restores both tasks after restart', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteHold = true
  })
  await invoke('favoritesStart', { accountId })
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 30000 })
    .toMatchObject({ stage: 'folder', cursor: '9007199254740993977' })
  const task = (await invoke('snapshot')).data.favorites
  await invoke('favoritesControl', { accountId, taskId: task.id, action: 'pause' })
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteHold = false
    ;(globalThis as any).__releaseFavorite?.()
    ;(globalThis as any).__favoriteHeadNew = true
  })
  const before = (await invoke('snapshot')).data.favorites
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: '更新顶部', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favoritesUpdate, { timeout: 20000 })
    .toMatchObject({ status: 'completed', added: 1, mode: 'update' })
  expect((await invoke('snapshot')).data.favorites).toEqual(before)
  await expect(page.locator('.list-caption')).toContainText('4 条内容')
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.favorites).toEqual(before)
  expect((await invoke('snapshot')).data.favoritesUpdate).toMatchObject({ status: 'completed', added: 1 })
})

test('skips an explicitly unavailable favorite during bulk uncollect and exposes it directly in filtered task results', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId, ids } = await prepareCollectedQueue(2)
  // The saves above are local-only (writeback disabled). Mark this one as a
  // confirmed cloud favorite so the task still has to skip an unreadable
  // platform copy; an unsynced local add is dropped locally instead.
  await app.evaluate(
    ({ app }, { accountId, workId }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
      const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      db.prepare(
        'UPDATE favorite_default_overrides SET synced=1 WHERE accountId=$accountId AND workId=$workId'
      ).run({ accountId, workId })
      db.prepare(
        'UPDATE favorite_member_overrides SET synced=1 WHERE accountId=$accountId AND workId=$workId'
      ).run({ accountId, workId })
      db.close()
    },
    { accountId, workId: ids[0]! }
  )
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__favoriteUnavailableDetail = id
  }, ids[0])
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '选择全部筛选结果', exact: true }).click()
  await page.getByRole('button', { name: '取消抖音收藏', exact: true }).click()
  await page.getByRole('button', { name: '确认取消抖音收藏', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike, { timeout: 25000 })
    .toMatchObject({ status: 'completed', failed: 1, success: 1, pending: 0, unknown: 0 })
  const task = page.getByRole('region', { name: '取消收藏任务', exact: true })
  await expect(task.getByRole('checkbox', { name: '仅看未完成的内容', exact: true })).toBeChecked()
  await expect(task.locator('.write-results li')).toHaveCount(1)
  await expect(task.locator('.write-results')).toContainText('已跳过')
  const skipped = task.locator('.write-results li')
  await expect(skipped.locator('details')).not.toHaveAttribute('open', '')
  await skipped.getByText('诊断详情', { exact: true }).click()
  await expect(skipped.locator('details[open] small')).toBeVisible()
  await expect(skipped.locator('details[open] small')).toContainText('ID ' + ids[0])
  const writes = await app.evaluate(() => (globalThis as any).__favoriteWrites)
  expect(
    writes
      .filter((write: any) => write.operation === 'favoriteRemove')
      .map((write: any) => write.body.aweme_id)
  ).toEqual([ids[1]])
  expect(
    (await invoke('query', { accountId, source: 'favorites' })).data.items.map((item: any) => item.id)
  ).toEqual([ids[0]])
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(2)
  await screenshot(info.outputPath('uncollect-skipped.png'))
})

test('drops an unsynced local favorite when its detail is unavailable instead of stranding the entry', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId, ids } = await prepareQueue(1)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await readyVideo()
  const queue = (await invoke('snapshot')).data.playback as QueueState
  const editor = await invoke('favoriteEditor', {
    accountId,
    queueId: queue.queueId,
    revision: queue.revision,
    workId: queue.work.id
  })
  expect(editor.ok).toBe(true)
  // Cloud writeback is off: the favorite exists only in the local database.
  expect((await invoke('favoriteSave', { accountId, token: editor.data.token, folderIds: [] })).ok).toBe(true)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__favoriteUnavailableDetail = id
  }, ids[0])
  expect(
    (await invoke('unlikeStart', { accountId, workIds: [ids[0]], mode: 'single', source: 'favorites' })).ok
  ).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike, { timeout: 25000 })
    .toMatchObject({ status: 'completed', success: 1, failed: 0, pending: 0, unknown: 0 })
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(0)
  const writes = await app.evaluate(() => (globalThis as any).__favoriteWrites ?? [])
  expect(writes.filter((write: any) => write.operation === 'favoriteRemove')).toEqual([])
})

test('pauses uncollect for an unexplained empty favorite detail without skipping or sending any writes', async () => {
  const { accountId, ids } = await prepareCollectedQueue(2)
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__favoriteWithheldDetail = id
  }, ids[0])
  expect(
    (await invoke('unlikeStart', { accountId, workIds: ids, mode: 'batch', source: 'favorites' })).ok
  ).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike)
    .toMatchObject({
      status: 'paused',
      pending: 2,
      failed: 0,
      unknown: 0,
      errorCode: 'UPSTREAM_RISK_CONTROL'
    })
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(2)
  expect(
    await app.evaluate(
      () =>
        ((globalThis as any).__favoriteWrites ?? []).filter(
          (call: any) => call.operation === 'favoriteRemove'
        ).length
    )
  ).toBe(0)
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        operation: 'detail',
        code: 'UPSTREAM_RISK_CONTROL',
        responseType: 'risk-control'
      })
    ])
  )
})

test('pauses likes on a status-only response without advancing its cursor and preserves the classified reason after restart', async () => {
  const { accountId } = await prepareQueue(2)
  const baseline = new Set((await invoke('runtimeEvents', { accountId })).data.map((event: any) => event.id))
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeLikesBare = true
  })
  expect((await invoke('collectionStart', { accountId, mode: 'incremental' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ status: 'paused', errorCode: 'UPSTREAM_RISK_CONTROL', cursor: '0', pages: 0 })
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(2)
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        operation: 'likes',
        rule: 'payload.bare_envelope',
        platformCode: '0',
        code: 'UPSTREAM_RISK_CONTROL'
      })
    ])
  )
  expect(events.some((event: any) => !baseline.has(event.id) && event.code === 'END_CONFIRMED')).toBe(false)
  expect(JSON.stringify(events)).not.toMatch(/SECRET_TRACE|PRIVATE_TRACE/)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    status: 'paused',
    cursor: '0',
    pages: 0
  })
  expect((await invoke('runtimeEvents', { accountId })).data).toEqual(events)
})

test('pauses a withheld favorite folder response without deferring it as malformed or clearing existing memberships', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareCollectedQueue(2)
  const before = (await invoke('favoriteFolders', { accountId })).data.find(
    (folder: any) => folder.id === '9007199254740993999'
  )
  expect(before.localCount).toBe(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteBareAt = 'folderItems'
    ;(globalThis as any).__favoriteRequests = []
  })
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 25000 })
    .toMatchObject({
      status: 'paused',
      folderId: before.id,
      cursor: '0',
      foldersDeferred: 0,
      errorCode: 'UPSTREAM_RISK_CONTROL'
    })
  const folders = (await invoke('favoriteFolders', { accountId })).data
  expect(folders.find((folder: any) => folder.id === before.id).localCount).toBe(2)
  const calls = await app.evaluate(() => (globalThis as any).__favoriteRequests)
  expect(calls.filter((call: any) => call.path.includes('/collects/video/list/'))).toHaveLength(1)
  expect((await invoke('runtimeEvents', { accountId })).data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ operation: 'folderItems', rule: 'payload.bare_envelope', platformCode: '0' })
    ])
  )
})

test('distinguishes rate limits, schema changes and risk responses in task recovery guidance and diagnostic rules', async ({}, info) => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = true
  })
  await invoke('favoritesStart', { accountId })
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites)
    .toMatchObject({ status: 'paused', errorCode: 'RATE_LIMITED' })
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  const card = page.getByRole('region', { name: '收藏同步', exact: true })
  await expect(taskMessage(card)).toContainText('暂时')
  await expect(taskButton(card, /^稍后重试/)).toBeDisabled()
  await expect(card.getByRole('button')).toHaveText(['更新顶部', '向下采集', '停止'])
  await expect(card.getByRole('button', { name: '更新顶部', exact: true })).toBeDisabled()
  await expect(card).not.toContainText(/断点|游标|SDK|空壳|UPSTREAM_|原接口/)
  const task = (await invoke('snapshot')).data.favorites
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = false
    ;(globalThis as any).__favoriteMalformedList = true
  })
  await advanceRecovery(accountId, ['favorites'])
  await invoke('favoritesControl', { accountId, taskId: task.id, action: 'resume' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites)
    .toMatchObject({ status: 'paused', errorCode: 'UPSTREAM_CHANGED' })
  await expect(taskMessage(card)).toContainText('当前版本暂时无法读取')
  await expect(page.getByRole('button', { name: '核验状态', exact: true })).toBeVisible()
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteMalformedList = false
    ;(globalThis as any).__favoriteRiskCode = true
  })
  await invoke('favoritesControl', { accountId, taskId: task.id, action: 'resume' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites)
    .toMatchObject({ status: 'paused', errorCode: 'UPSTREAM_RISK_CONTROL' })
  await expect(taskMessage(card)).toContainText('暂时')
  await expect(taskButton(card, /^稍后重试/)).toBeDisabled()
  await expect(card.getByRole('button')).toHaveText(['更新顶部', '向下采集', '停止'])
  await expect(card.getByRole('button', { name: '更新顶部', exact: true })).toBeDisabled()
  await page.getByText('诊断与运行记录', { exact: true }).click()
  await page
    .locator('.history details summary')
    .evaluateAll((nodes) => nodes.forEach((node) => ((node.parentElement as HTMLDetailsElement).open = true)))
  await expect(page.locator('.history')).toContainText('http.rate_limit')
  await expect(page.locator('.history')).toContainText('payload.schema')
  await expect(page.locator('.history')).toContainText('envelope.risk_code')
  await expect(page.locator('.history')).toContainText('平台状态 8')
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests.length)).toBe(3)
  expect(JSON.stringify((await invoke('runtimeEvents', { accountId })).data)).not.toContain('SECRET_MESSAGE')
  await screenshot(info.outputPath('recovery-guidance.png'))
})

test('holds a restricted collection until its next-attempt time without resetting progress or blocking healthy detail reads', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = true
  })
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites)
    .toMatchObject({ status: 'paused', errorCode: 'RATE_LIMITED', cursor: '0', pages: 0 })
  const snapshot = (await invoke('snapshot')).data
  const task = snapshot.favorites
  const wait = snapshot.recovery.find(
    (state: any) => state.accountId === accountId && state.operation === 'favorites'
  )
  expect(wait).toMatchObject({ code: 'RATE_LIMITED' })
  expect(wait.retryAt).toBeGreaterThan(await app.evaluate(() => Date.now()))
  const before = await app.evaluate(() => (globalThis as any).__favoriteRequests.length)
  const identityCalls = await app.evaluate(
    () =>
      ((globalThis as any).__mylikeTestCalls as string[]).filter((url) => url.includes('/profile/self/'))
        .length
  )
  for (let i = 0; i < 3; i++) {
    for (const [command, input] of [
      ['favoritesStart', { accountId }],
      ['favoritesStart', { accountId, mode: 'update' }],
      ['favoritesControl', { accountId, taskId: task.id, action: 'resume' }],
      ['favoritesProbe', { accountId }]
    ] as const) {
      expect(await invoke(command, input)).toMatchObject({
        ok: false,
        error: { code: 'RATE_LIMITED', retryAt: wait.retryAt }
      })
    }
  }
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests.length)).toBe(before)
  expect(
    await app.evaluate(
      () =>
        ((globalThis as any).__mylikeTestCalls as string[]).filter((url) => url.includes('/profile/self/'))
          .length
    )
  ).toBe(identityCalls)
  expect((await invoke('snapshot')).data.favorites).toEqual(task)
  expect((await invoke('media', { accountId, workId })).ok).toBe(true)
  expect((await invoke('login', { accountId })).ok).toBe(true)
  expect((await invoke('media', { accountId, workId })).ok).toBe(true)
  expect(
    (await invoke('snapshot')).data.recovery.find((state: any) => state.operation === 'favorites')?.retryAt
  ).toBe(wait.retryAt)
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests.length)).toBe(before)
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  const card = page.getByRole('region', { name: '收藏同步', exact: true })
  await expect(card).not.toContainText(/断点|游标|SDK|空壳|UPSTREAM_/)
  await expect(card).not.toContainText('账号已恢复')
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = false
  })
  await advanceRecovery(accountId, ['favorites'])
  expect((await invoke('probe', { accountId })).ok).toBe(true)
  expect((await invoke('snapshot')).data.favorites).toEqual(task)
  expect((await invoke('favoritesControl', { accountId, taskId: task.id, action: 'resume' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 40000 })
    .toMatchObject({ id: task.id, status: 'completed' })
  expect(
    (await invoke('snapshot')).data.recovery.some(
      (state: any) => state.accountId === accountId && state.operation === 'favorites'
    )
  ).toBe(false)
})

test('stops a pending collection network retry without sending another request or restarting after account switch', async () => {
  test.setTimeout(testTimeout(30000))
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteNetworkFailure = true
  })
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect.poll(() => app.evaluate(() => (globalThis as any).__favoriteRequests?.length ?? 0)).toBe(1)
  await expect.poll(async () => (await invoke('snapshot')).data.favoritesActivity).toBe('waiting')
  const task = (await invoke('snapshot')).data.favorites
  expect((await invoke('favoritesControl', { accountId, taskId: task.id, action: 'stop' })).ok).toBe(true)
  const other = (await invoke('createAccount', { name: '停止后切换账号' })).data.id
  await page.waitForTimeout(3500)
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests.length)).toBe(1)
  expect((await invoke('snapshot')).data.activeAccountId).toBe(other)
  expect((await invoke('switchAccount', { accountId })).ok).toBe(true)
  expect((await invoke('snapshot')).data.favorites).toMatchObject({
    id: task.id,
    status: 'stopped',
    pages: 0,
    cursor: '0'
  })
})

test('keeps a folder wait scoped to that read while allowing new favorites to update', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimitedScope = 'folderItems'
  })
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 40000 })
    .toMatchObject({ status: 'paused', stage: 'folder', errorCode: 'RATE_LIMITED' })
  const before = (await invoke('snapshot')).data
  const task = before.favorites
  const wait = before.recovery.find((state: any) => state.operation === 'folderItems')
  expect(wait).toMatchObject({ accountId, code: 'RATE_LIMITED' })
  const folderReads = await app.evaluate(
    () =>
      (globalThis as any).__favoriteRequests.filter((request: any) =>
        request.path.includes('/collects/video/list/')
      ).length
  )
  expect(folderReads).toBe(1)
  expect(await invoke('favoritesProbe', { accountId })).toMatchObject({
    ok: false,
    error: { code: 'RATE_LIMITED', retryAt: wait.retryAt }
  })
  expect((await invoke('favoritesStart', { accountId, mode: 'update' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favoritesUpdate, { timeout: 20000 })
    .toMatchObject({ status: 'completed' })
  const after = (await invoke('snapshot')).data
  expect(after.favorites).toEqual(task)
  expect(after.recovery.find((state: any) => state.operation === 'folderItems')).toEqual(wait)
  expect(
    await app.evaluate(
      () =>
        (globalThis as any).__favoriteRequests.filter((request: any) =>
          request.path.includes('/collects/video/list/')
        ).length
    )
  ).toBe(folderReads)
  expect((await invoke('media', { accountId, workId })).ok).toBe(true)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteMalformedList = true
  })
  expect((await invoke('favoritesStart', { accountId, mode: 'update' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favoritesUpdate)
    .toMatchObject({ status: 'paused', errorCode: 'UPSTREAM_CHANGED' })
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  const card = page.getByRole('region', { name: '收藏同步', exact: true })
  await expect(taskMessage(card)).toContainText('暂时')
  await expect(page.getByRole('region', { name: '账号状态' })).toContainText('当前版本暂时无法读取')
  await expect(card.getByRole('button')).toHaveText(['更新顶部', '向下采集', '停止'])
  expect((await invoke('snapshot')).data.favorites).toEqual(task)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteMalformedList = false
    ;(globalThis as any).__favoriteRateLimitedScope = null
  })
  await advanceRecovery(accountId, ['folderItems'])
  expect((await invoke('favoritesControl', { accountId, taskId: task.id, action: 'resume' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 40000 })
    .toMatchObject({ id: task.id, status: 'completed', foldersDone: 2, foldersTotal: 2 })
})

test('unified health checks are read-only, show real green status and keep exactly three collection actions', async ({}, info) => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-uncertain/)
  await expect(page.locator('.connection-avatar')).toHaveCSS('color', 'rgb(214, 175, 94)')
  await expect(page.locator('.collection-controls').first()).toHaveCSS('display', 'flex')
  await expect(page.locator('.simple-task').first()).toHaveCSS('border-top-style', 'solid')
  expect(
    await page
      .locator('.simple-task')
      .first()
      .evaluate((node) => parseFloat(getComputedStyle(node).borderTopWidth))
  ).toBeGreaterThan(0)
  for (const name of ['自动采集任务', '收藏同步'])
    await expect(page.getByRole('region', { name, exact: true }).getByRole('button')).toHaveText([
      '更新顶部',
      '向下采集',
      '停止'
    ])
  for (const name of ['喜欢：采集一页', '喜欢：继续下一页', '检查同步状态', '停止当前请求', '释放页面引擎'])
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '核验状态', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.health)
    .toMatchObject({ status: 'normal', checking: false })
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-normal/)
  await expect(page.locator('.connection-avatar')).toHaveCSS('color', 'rgb(86, 184, 148)')
  expect((await invoke('query', { accountId })).data.total).toBe(0)
  expect((await invoke('snapshot')).data.collection).toBeNull()
  expect((await invoke('snapshot')).data.favorites).toBeNull()
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/collects/video/list/'))
    )
  ).toBe(true)
  await invoke('checkHealth', { accountId })
  expect((await invoke('snapshot')).data.health.status).toBe('normal')
  await screenshot(info.outputPath('health-normal.png'))
  const card = page.getByRole('region', { name: '自动采集任务', exact: true })
  await card.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
  expect((await invoke('query', { accountId })).data.total).toBeGreaterThan(0)
  await expect(card.getByRole('button')).toHaveText(['更新顶部', '向下采集', '停止'])
})

test('unified health counts three real failed rounds, resets on recovery and isolates accounts', async ({}, info) => {
  const { accountId } = await prepareQueue(2)
  const total = (await invoke('query', { accountId })).data.total
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteNetworkFailure = true
  })
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  for (let round = 1; round <= 3; round++) {
    await page.getByRole('button', { name: '核验状态', exact: true }).click()
    await expect
      .poll(async () => {
        const h = (await invoke('snapshot')).data.health
        return { checking: h.checking, entry: h.entries.find((e: any) => e.operation === 'favorites') }
      })
      .toMatchObject({
        checking: false,
        entry: { failures: round, status: round === 3 ? 'abnormal' : 'uncertain' }
      })
    await expect(page.locator('.connection-avatar')).toHaveClass(
      round === 3 ? /health-abnormal/ : /health-uncertain/
    )
  }
  expect((await invoke('query', { accountId })).data.total).toBe(total)
  expect(await app.evaluate(() => ((globalThis as any).__favoriteWrites ?? []).length)).toBe(0)
  await expect(page.locator('.connection-avatar')).toHaveCSS('color', 'rgb(235, 116, 116)')
  await screenshot(info.outputPath('health-abnormal.png'))
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteNetworkFailure = false
  })
  await page.getByRole('button', { name: '核验状态', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.health)
    .toMatchObject({ status: 'normal', checking: false })
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-normal/)
  await expect(page.locator('.connection-avatar')).toHaveCSS('color', 'rgb(86, 184, 148)')
  expect(
    (await invoke('snapshot')).data.health.entries.find((e: any) => e.operation === 'favorites').failures
  ).toBe(0)
  const other = (await invoke('createAccount', { name: '另一个账号' })).data.id
  await expect.poll(async () => (await invoke('snapshot')).data.activeAccountId).toBe(other)
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-uncertain/)
})

test('unified fixed stop preserves task progress and never resumes collection after health verification', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = '0'
  })
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  const card = page.getByRole('region', { name: '自动采集任务', exact: true })
  await card.getByRole('button', { name: '更新顶部', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('running')
  await card.getByRole('button', { name: '停止', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('stopped')
  const stopped = (await invoke('snapshot')).data.collection
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = null
    ;(globalThis as any).__mylikeReleaseLikes?.()
  })
  await page.getByRole('button', { name: '核验状态', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.health)
    .toMatchObject({ status: 'normal', checking: false })
  expect((await invoke('snapshot')).data.collection).toEqual(stopped)
  await card.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
  expect((await invoke('query', { accountId })).data.total).toBeGreaterThan(0)
})

test('unified health opens required login then finishes content checks without starting a collection', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
  })
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  await page.getByRole('button', { name: '核验状态', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.authentication?.kind).toBe('login')
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('visible')
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
  })
  await expect
    .poll(async () => (await invoke('snapshot')).data.health, { timeout: 20000 })
    .toMatchObject({ status: 'normal', checking: false })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  const state = (await invoke('snapshot')).data
  expect(state.collection).toBeNull()
  expect(state.favorites).toBeNull()
  expect((await invoke('query', { accountId })).data.total).toBe(0)
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-normal/)
  await expect(page.locator('.connection-avatar')).toHaveCSS('color', 'rgb(86, 184, 148)')
})

test('unified health keeps bare payload uncertain and does not count a blocked retry as another failure', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeLikesBare = true
  })
  const reads = () =>
    app.evaluate(
      () =>
        ((globalThis as any).__mylikeTestCalls ?? []).filter((url: string) =>
          url.includes('/aweme/favorite/')
        ).length
    )
  const before = await reads()
  const one = await invoke('checkHealth', { accountId })
  expect(one.data.entries.find((e: any) => e.operation === 'likes')).toMatchObject({
    status: 'uncertain',
    failures: 1,
    rule: 'payload.bare_envelope'
  })
  expect(
    (await invoke('checkHealth', { accountId })).data.entries.find((e: any) => e.operation === 'likes')
  ).toMatchObject({ status: 'uncertain', failures: 1 })
  expect(await reads()).toBe(before + 1)
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  await page.getByRole('button', { name: '连接与任务', exact: true }).click()
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-uncertain/)
})




test('tmp: waiting book pages and turning', async () => {
  test.setTimeout(testTimeout(240000))
  // Folio preloads in the idle time only in double-page mode and with a text
  // work in the library: this test drives its frame directly, so set both up.
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeArticle = true
  })
  await prepareQueue(1)
  await useDoublePageText()
  const folioFrame = () => page.frames().find((c) => /\/folio\/index\.html/.test(c.url()))
  await expect.poll(() => page.locator('iframe.folio-frame').count(), { timeout: 30000 }).toBe(1)
  await expect
    .poll(
      async () =>
        (await folioFrame()?.evaluate(() => Boolean((window as any).folioReady)).catch(() => false)) ??
        false,
      { timeout: 90000, intervals: [250, 500, 1000] }
    )
    .toBe(true)
  const send = (book: Record<string, unknown>) =>
    page.evaluate(async (input) => {
      const iframe = document.querySelector('iframe.folio-frame') as HTMLIFrameElement
      const started = performance.now()
      return await new Promise<any>((resolve) => {
        const onMsg = (e: MessageEvent) => {
          if (e.source !== iframe.contentWindow) return
          const d = e.data
          if (!d || typeof d !== 'object') return
          if (d.type === 'mylike:opened' || d.type === 'mylike:error') {
            window.removeEventListener('message', onMsg)
            resolve({ ...d, ms: Math.round(performance.now() - started) })
          }
        }
        window.addEventListener('message', onMsg)
        setTimeout(() => resolve({ type: 'timeout' }), 90000)
        iframe.contentWindow!.postMessage({ type: 'mylike:open', book: input }, '*')
      })
    }, book)
  const cover = 'https://fixture.douyinpic.com/cover.svg'
  const waiting = await send({ id: '7381234567890123456', title: '渲染测试', author: '测试作者', markdown: '', cover })
  console.log('TMP waiting', JSON.stringify(waiting))
  const frame = folioFrame()!
  const snap = () =>
    frame.evaluate(() => {
      const r = (window as any).folio.reader
      return {
        phase: r.phase,
        s: r.s,
        sTarget: r.sTarget,
        leaves: r.d?.leaves,
        dPages: r.d?.pages,
        metaPages: r.meta?.pages,
        hasDoc: !!r.doc,
        flights: (r.flights || []).length,
        pages: [...(r.pages || new Map()).entries()].map(([n, rec]: any) => ({ n, tex: !!rec.tex, h: rec.h, pending: rec.pending }))
      }
    })
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(2000)
    const s = await snap()
    console.log(`TMP wait t+${(i + 1) * 2}s`, JSON.stringify(s))
    if (s.pages.some((p: any) => p.n === 1 && p.tex)) break
  }
  const body = '# 一 · 开始\n\n' + '这是一段很长的正文，用来占满好几页纸，让读者能够翻页阅读下去。\n\n'.repeat(120)
  const full = await send({ id: '7381234567890123456', title: '渲染测试', author: '测试作者', markdown: body, cover })
  console.log('TMP full', JSON.stringify(full))
  await page.waitForTimeout(8000)
  console.log('TMP full snap', JSON.stringify(await snap()))
  await frame.evaluate(() => (window as any).folio.reader.next())
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(3000)
    const s = await snap()
    console.log(`TMP turn t+${(i + 1) * 3}s`, JSON.stringify({ phase: s.phase, s: s.s, sTarget: s.sTarget, flights: s.flights, pages: s.pages }))
    if (s.s > 0) break
  }
})

test('folio pills carry the text work controls', async ({}, info) => {
  test.setTimeout(testTimeout(360000))
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeArticle = true
  })
  await prepareQueue(3)
  await useDoublePageText()
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  const article = page.locator('.article-view.folio-view')
  await expect(article).toBeVisible()
  const folioFrame = () =>
    page.frames().find((candidate) => /\/folio\/index\.html/.test(candidate.url()))
  const titleOf = async () => (await invoke('snapshot')).data.playback.work.title
  const firstTitle = await titleOf()
  const readerAt = (wanted: string) =>
    expect
      .poll(
        async () => {
          const frame = folioFrame()
          if (!frame) return false
          return frame
            .evaluate((title) => {
              const reader = (window as any).folio?.reader
              return Boolean(
                reader &&
                reader.isOpen &&
                reader.phase === 'reading' &&
                reader.meta?.title === title &&
                reader.meta?.pages > 4
              )
            }, wanted)
            .catch(() => false)
        },
        { timeout: 120000, intervals: [250, 500, 1000] }
      )
      .toBe(true)
  await readerAt(firstTitle)
  const frame = folioFrame()!
  for (const id of ['#rb-pen', '#rb-pencil', '#rb-yellow', '#rb-pink', '#rb-eraser', '#rb-hand', '#rb-mag', '#rb-undo', '#rb-redo'])
    await expect(frame.locator(id)).toBeHidden()
  await expect(frame.locator('#rb-prev')).toBeVisible()
  await expect(frame.locator('#rb-next')).toBeVisible()
  await expect(frame.locator('#rb-bookmark')).toBeVisible()
  await expect(frame.locator('#my-count')).toHaveText('1 / 3')
  await expect(frame.locator('#my-prev')).toBeDisabled()
  await expect(frame.locator('#my-next')).toBeEnabled()
  await expect(frame.locator('#my-music')).toBeHidden()
  await expect(frame.locator('#my-play')).toBeDisabled()
  // Like: the app's confirmation dialog comes up over the book.
  await frame.locator('#my-like').click()
  const unlikeDialog = page.getByRole('dialog', { name: '取消抖音点赞' })
  await expect(unlikeDialog).toBeVisible()
  await expect(unlikeDialog).toContainText('1 条作品')
  await unlikeDialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(unlikeDialog).toBeHidden()
  // Folio's own bookmark pill belongs to Folio again: a click toggles the
  // page bookmark and never opens the app's favorite dialog.
  const bookmark = frame.locator('#rb-bookmark')
  await expect(bookmark).toBeEnabled()
  const atBookmark = await frame.evaluate(() => (window as any).folio.reader.s)
  const spreads = () =>
    frame.evaluate(() => {
      const reader = (window as any).folio.reader
      return { bookmarks: reader.meta.bookmarks || [], fav: reader.meta.mylikeFav ?? null }
    })
  await bookmark.click()
  await expect(bookmark).toHaveAttribute('aria-pressed', 'true')
  expect(await spreads()).toEqual({ bookmarks: [atBookmark], fav: null })
  await expect(page.getByRole('dialog', { name: '选择收藏夹', exact: true })).toHaveCount(0)
  await bookmark.click()
  await expect(bookmark).toHaveAttribute('aria-pressed', 'false')
  expect(await spreads()).toEqual({ bookmarks: [], fav: null })
  // The platform favorite is the star pill in the bottom tray: a click opens
  // the folder picker, a right click goes straight to picking a folder.
  const fav = frame.locator('#my-fav')
  await expect(fav).toBeVisible()
  await expect(fav).toBeEnabled()
  await expect(fav).toHaveAttribute('aria-pressed', 'false')
  await fav.click()
  const favDialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await expect(favDialog).toBeVisible()
  expect(await spreads()).toEqual({ bookmarks: [], fav: null })
  // Saving to the default favorites list marks the work as a favorite without
  // touching the book's bookmarks.
  await favDialog.getByRole('checkbox', { name: '默认收藏列表', exact: true }).check()
  await favDialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(favDialog).toHaveCount(0)
  await expect(fav).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(async () => (await spreads()).fav).toBe(null)
  expect(await spreads()).toEqual({ bookmarks: [], fav: null })
  // Leaving the favorites confirms first, then clears the star.
  await fav.click()
  const unfavDialog = page.getByRole('dialog', { name: '取消抖音收藏', exact: true })
  await expect(unfavDialog).toBeVisible()
  await unfavDialog.getByRole('button', { name: '确认取消抖音收藏', exact: true }).click()
  await expect(fav).toHaveAttribute('aria-pressed', 'false')
  expect(await spreads()).toEqual({ bookmarks: [], fav: null })
  // Comments: the panel opens as a drawer over the book, not behind it.
  await frame.locator('#my-comments').click()
  const comments = page.locator('.comments-panel')
  await expect(comments).toBeVisible()
  expect(
    await page.evaluate(() => {
      const panel = document.querySelector('.comments-panel')
      if (!panel) return false
      const box = panel.getBoundingClientRect()
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      return !!hit && panel.contains(hit)
    })
  ).toBe(true)
  await screenshot(info.outputPath('article-view-chrome.png'))
  await frame.locator('#my-comments').click()
  await expect(comments).toHaveCount(0)
  // Next steps to the next text work and opens it in the same Folio frame.
  await frame.locator('#my-next').click()
  await expect.poll(titleOf, { timeout: 30000 }).not.toBe(firstTitle)
  const secondTitle = await titleOf()
  await readerAt(secondTitle)
  await expect(frame.locator('#my-count')).toHaveText('2 / 3')
  await expect(frame.locator('#my-prev')).toBeEnabled()
  await expect(frame.locator('#my-next')).toBeEnabled()
  await expect(page.locator('.comments-panel')).toHaveCount(0)
  // Up / down arrows step between text works; left / right are still Folio's own page keys.
  const focusReader = () => frame.locator('#rb-pages').focus()
  await focusReader()
  await page.keyboard.press('ArrowDown')
  await expect.poll(titleOf, { timeout: 30000 }).not.toBe(secondTitle)
  const thirdTitle = await titleOf()
  await readerAt(thirdTitle)
  await expect(frame.locator('#my-count')).toHaveText('3 / 3')
  await expect(frame.locator('#my-next')).toBeDisabled()
  await focusReader()
  await page.keyboard.press('ArrowUp')
  await expect.poll(titleOf, { timeout: 30000 }).not.toBe(thirdTitle)
  await readerAt(secondTitle)
  await expect(frame.locator('#my-count')).toHaveText('2 / 3')
  // Pick a point on the book and one on the desk around it (frame coordinates).
  const points = await frame.evaluate(() => {
    const reader = (window as any).folio.reader
    const w = window.innerWidth
    const h = window.innerHeight
    let inside: [number, number] | null = null
    let outside: [number, number] | null = null
    for (let y = 120; y < h - 120 && !(inside && outside); y += 40)
      for (let x = 60; x < w - 60 && !(inside && outside); x += 40) {
        if (reader.hitBook(x, y)) {
          if (!inside) inside = [x, y]
        } else if (!outside) outside = [x, y]
      }
    return { inside, outside }
  })
  expect(points.inside).not.toBeNull()
  expect(points.outside).not.toBeNull()
  const box = (await article.locator('iframe.folio-frame').boundingBox())!
  const spreadIndex = () => frame.evaluate(() => (window as any).folio.reader.s)
  // On the desk around the book the wheel steps to the next text work.
  await page.mouse.move(box.x + points.outside![0], box.y + points.outside![1])
  await page.mouse.wheel(0, 120)
  await expect.poll(titleOf, { timeout: 30000 }).not.toBe(secondTitle)
  const thirdAgain = await titleOf()
  await readerAt(thirdAgain)
  await expect(frame.locator('#my-count')).toHaveText('3 / 3')
  // Over the book the wheel turns Folio's pages.
  const beforeTurn = await spreadIndex()
  await page.mouse.move(box.x + points.inside![0], box.y + points.inside![1])
  await page.mouse.wheel(0, 120)
  await expect
    .poll(spreadIndex, { timeout: 90_000, intervals: [250, 500, 1000] })
    .toBeGreaterThan(beforeTurn)
  await screenshot(info.outputPath('article-view-chrome-next.png'))
})

test('folio book list switches works through the app and reports unavailable ones', async ({}, info) => {
  test.setTimeout(testTimeout(360000))
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeArticle = true
  })
  await prepareQueue(2)
  await useDoublePageText()
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  const article = page.locator('.article-view.folio-view')
  await expect(article).toBeVisible()
  const folioFrame = () =>
    page.frames().find((candidate) => /\/folio\/index\.html/.test(candidate.url()))
  const playbackWork = async () => (await invoke('snapshot')).data.playback.work
  const readerAt = (wanted: string) =>
    expect
      .poll(
        async () => {
          const frame = folioFrame()
          if (!frame) return false
          return frame
            .evaluate((title) => {
              const reader = (window as any).folio?.reader
              return Boolean(
                reader &&
                reader.isOpen &&
                reader.phase === 'reading' &&
                reader.meta?.title === title &&
                reader.meta?.pages > 4
              )
            }, wanted)
            .catch(() => false)
        },
        { timeout: 120000, intervals: [250, 500, 1000] }
      )
      .toBe(true)
  const first = await playbackWork()
  await readerAt(first.title)
  // Both text works have been opened once, so Folio's own book list keeps a copy of each.
  await folioFrame()!.locator('#my-next').click()
  await expect.poll(async () => (await playbackWork()).id, { timeout: 30000 }).not.toBe(first.id)
  const second = await playbackWork()
  await readerAt(second.title)
  const frame = folioFrame()!
  const shelfClick = async (title: string) => {
    await frame.evaluate(() => (window as any).folio.ui.openIndex())
    const row = frame.locator('.rows.books button[data-id]').filter({ hasText: title })
    await expect(row).toHaveCount(1)
    await row.click()
  }
  // Picking a book on Folio's shelf panel goes through the app (queue move), not
  // Folio's local copy: a work the platform no longer serves reports its error.
  await shelfClick(first.title)
  await expect.poll(async () => (await playbackWork()).id, { timeout: 30000 }).toBe(first.id)
  await readerAt(first.title)
  await expect(page.locator('.article-view .folio-loading.is-error')).toHaveCount(0)
  // The renderer keeps a work's media for two minutes after it was fetched; let
  // that lapse so picking the work on the shelf asks the platform again.
  await page.waitForTimeout(125000)
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__favoriteUnavailableDetail = id
  }, second.id)
  await shelfClick(second.title)
  await expect.poll(async () => (await playbackWork()).id, { timeout: 30000 }).toBe(second.id)
  const failure = page.locator('.article-view .folio-loading.is-error')
  await expect(failure).toBeVisible({ timeout: 60000 })
  await expect(failure).toContainText('不可访问')
  await screenshot(info.outputPath('article-view-shelf-unavailable.png'))
})

test('imports a local folder’s text file as a text work read in the Folio reader', async ({}, info) => {
  test.setTimeout(testTimeout(240000))
  const accountId = await addAccount()
  const folder = join(profile, '本地书夹')
  mkdirSync(folder, { recursive: true })
  writeFileSync(
    join(folder, '示例作者（example_user）-长夜.txt'),
    '第一段正文，讲的是夜色里的长街。\n\n第二段正文，讲的是清晨的雾。\n',
    'utf8'
  )
  // The folder picker is replaced by the fixture folder.
  await app.evaluate(({ dialog }, dirs) => {
    ;(dialog as unknown as { showOpenDialog: unknown }).showOpenDialog = async () => ({
      canceled: false,
      filePaths: dirs
    })
  }, [folder])
  const imported = await invoke('favoriteDrawerImportLocal', { accountId, title: null })
  expect(imported.ok).toBe(true)
  expect(imported.data.drawers).toMatchObject([{ title: '本地书夹', localMedia: true }])
  const drawer = imported.data.drawers[0]
  const drawerPage = async () =>
    invoke('query', {
      accountId,
      folderId: drawer.id,
      source: 'favorites',
      mediaType: 'all',
      sort: 'published',
      direction: 'desc',
      limit: 20,
      offset: 0
    })
  // Works stream into the drawer in the background.
  await expect
    .poll(async () => {
      const result = await drawerPage()
      return result.ok ? result.data.items.map((item: { mediaType: string; title: string }) => `${item.mediaType}:${item.title}`) : []
    }, { timeout: 30000 })
    .toEqual(['text:长夜'])
  const item = (await drawerPage()).data.items[0]
  expect(item).toMatchObject({
    title: '长夜',
    author: '示例作者',
    authorId: 'example_user',
    mediaType: 'text'
  })
  // The media command hands the reader the local file, never a platform request.
  const media = await invoke('media', { accountId, workId: item.id })
  expect(media.ok).toBe(true)
  expect(media.data.textBook).toMatchObject({ name: '示例作者（example_user）-长夜.txt' })
  expect(media.data.textBook.url).toBe(`mylike://local/book/${encodeURIComponent(item.id)}`)
  expect(media.data.textBook.fingerprint).toBeTruthy()
  await page.getByRole('button', { name: '收藏柜', exact: true }).click()
  const drawerCard = page.getByRole('button', { name: '打开抽屉 本地书夹', exact: true })
  await expect(drawerCard).toBeVisible()
  await drawerCard.click()
  // The local folder holds only text works, so its filter bar shows only that
  // single format block; pressing the selected “文字” opens Folio's 3D shelf.
  const drawerTextFilter = page.getByRole('button', { name: '文字', exact: true })
  await expect(drawerTextFilter).toBeVisible()
  await expect(page.locator('.cabinet-filter-bar .segmented button')).toHaveCount(1)
  await drawerTextFilter.click()
  await expect(drawerTextFilter).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.work-card')).toHaveCount(1)
  await expect(page.getByRole('button', { name: /文字 长夜 @示例作者/ })).toBeVisible()
  await drawerTextFilter.click()
  const shelfArticle = page.locator('.article-view.is-shelf')
  await expect(shelfArticle).toBeVisible()
  await expect(page.locator('.folio-shelf-back')).toBeVisible()
  // A local-media drawer's shelf keeps Folio's own top bar including “Add books”.
  await expect
    .poll(async () => {
      const current = page.frames().find((candidate) => /\/folio\/index\.html/.test(candidate.url()))
      if (!current) return false
      return current
        .evaluate(() => {
          const shown = (id: string) => {
            const el = document.getElementById(id)
            return !!el && getComputedStyle(el).display !== 'none'
          }
          return document.body.dataset.mode === 'shelf' && shown('add-btn') && shown('sort-btn')
        })
        .catch(() => false)
    }, { timeout: 30000, intervals: [250, 500, 1000] })
    .toBe(true)
  // The drawer's text work was never opened in Folio yet (so Folio has no book
  // for it in its own library): the shelf still stands a book for it, from the
  // scope the host sent, and not the empty notice.
  await expect
    .poll(
      async () => {
        const current = page.frames().find((candidate) => /\/folio\/index\.html/.test(candidate.url()))
        if (!current) return []
        return current
          .evaluate(() => (window as any).folio?.shelf?.entries?.map((entry: any) => entry.meta.title) ?? [])
          .catch(() => [])
      },
      { timeout: 30000, intervals: [250, 500, 1000] }
    )
    .toEqual(['长夜'])
  await expect(page.locator('.folio-shelf-empty')).toHaveCount(0)
  await page.locator('.folio-shelf-back').click()
  await expect(shelfArticle).toHaveCount(0)
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeVisible()
  // Even with the single-page preference the local file opens in Folio (double page).
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  expect(preferences.textDisplay).toBe('single')
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  const article = page.locator('.article-view.folio-view')
  await expect(article).toBeVisible()
  const folioFrame = () =>
    page.frames().find((candidate) => /\/folio\/index\.html/.test(candidate.url()))
  await expect
    .poll(
      async () => {
        const frame = folioFrame()
        if (!frame) return false
        return frame
          .evaluate(() => {
            const reader = (window as any).folio?.reader
            return Boolean(
              reader && reader.isOpen && reader.phase === 'reading' && reader.meta?.title === '长夜'
            )
          })
          .catch(() => false)
      },
      { timeout: 120000, intervals: [250, 500, 1000] }
    )
    .toBe(true)
  const frame = folioFrame()!
  const meta = await frame.evaluate(() => {
    const reader = (window as any).folio.reader
    return {
      title: reader.meta.title,
      author: reader.meta.author,
      pages: reader.meta.pages,
      text: Boolean(reader.meta.text),
      source: reader.meta.source
    }
  })
  expect(meta).toMatchObject({ title: '长夜', author: '示例作者', text: true })
  expect(meta.pages).toBeGreaterThan(0)
  // A file book is keyed by the file's version, not by an article's markdown.
  expect(meta.source).toMatch(/:f1-/)
  await screenshot(info.outputPath('article-view-local-file.png'))
  // The local work stands on Folio's 3D shelf too: opened from the likes list's
  // “文字” filter (pressed twice), picking it goes through the app and lands back
  // in the reader — a local-folder work is found through its drawer's folders.
  await frame.locator('#rb-close').click()
  await expect(page.getByRole('heading', { name: '本地书夹', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  const textFilter = page.locator('.filter-bar .segmented button', { hasText: '文字' })
  await expect(textFilter).toBeVisible()
  await textFilter.click()
  await expect(textFilter).toHaveAttribute('aria-pressed', 'true')
  await textFilter.click()
  await expect(article).toHaveClass(/is-shelf/)
  await expect(page.locator('.folio-shelf-back')).toBeVisible()
  await expect.poll(() => frame.evaluate(() => document.body.dataset.mode)).toBe('shelf')
  await frame.evaluate(() => (window as any).folio.openSelected())
  await expect(page.locator('.article-view.is-shelf')).toHaveCount(0)
  await expect(article).toBeVisible()
  await expect
    .poll(async () => (await invoke('snapshot')).data.playback.work.id, { timeout: 30000 })
    .toBe(item.id)
  await expect
    .poll(
      async () => {
        const current = folioFrame()
        if (!current) return false
        return current
          .evaluate(() => {
            const reader = (window as any).folio?.reader
            return Boolean(
              reader && reader.isOpen && reader.phase === 'reading' && reader.meta?.title === '长夜'
            )
          })
          .catch(() => false)
      },
      { timeout: 120000, intervals: [250, 500, 1000] }
    )
    .toBe(true)
})

/** A one-page PDF (Helvetica, "Hello PDF") with a correct xref table. */
function minimalPdf(): Buffer {
  const stream = 'BT /F1 18 Tf 40 300 Td (Hello PDF) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ]
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(pdf.length)
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

test('opens a local folder’s PDF as a book in the Folio reader', async ({}, info) => {
  test.setTimeout(testTimeout(240000))
  const accountId = await addAccount()
  const folder = join(profile, 'PDF 书夹')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, '手册.pdf'), minimalPdf())
  await app.evaluate(({ dialog }, dirs) => {
    ;(dialog as unknown as { showOpenDialog: unknown }).showOpenDialog = async () => ({
      canceled: false,
      filePaths: dirs
    })
  }, [folder])
  const imported = await invoke('favoriteDrawerImportLocal', { accountId, title: null })
  expect(imported.ok).toBe(true)
  const drawer = imported.data.drawers[0]
  const drawerPage = async () =>
    invoke('query', {
      accountId,
      folderId: drawer.id,
      source: 'favorites',
      mediaType: 'all',
      sort: 'published',
      direction: 'desc',
      limit: 20,
      offset: 0
    })
  await expect
    .poll(async () => {
      const result = await drawerPage()
      return result.ok ? result.data.items.map((item: { title: string }) => item.title) : []
    }, { timeout: 30000 })
    .toEqual(['手册'])
  const item = (await drawerPage()).data.items[0]
  const media = await invoke('media', { accountId, workId: item.id })
  expect(media.ok).toBe(true)
  expect(media.data.textBook).toMatchObject({ name: '手册.pdf' })
  await page.getByRole('button', { name: '收藏柜', exact: true }).click()
  const drawerCard = page.getByRole('button', { name: '打开抽屉 PDF 书夹', exact: true })
  await expect(drawerCard).toBeVisible()
  await drawerCard.click()
  await expect(page.locator('.work-card')).toHaveCount(1)
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  const article = page.locator('.article-view.folio-view')
  await expect(article).toBeVisible()
  const folioFrame = () =>
    page.frames().find((candidate) => /\/folio\/index\.html/.test(candidate.url()))
  await expect
    .poll(
      async () => {
        const frame = folioFrame()
        if (!frame) return false
        return frame
          .evaluate(() => {
            const reader = (window as any).folio?.reader
            return Boolean(
              reader && reader.isOpen && reader.phase === 'reading' && reader.meta?.title === '手册'
            )
          })
          .catch(() => false)
      },
      { timeout: 120000, intervals: [250, 500, 1000] }
    )
    .toBe(true)
  const frame = folioFrame()!
  const meta = await frame.evaluate(() => {
    const reader = (window as any).folio.reader
    return {
      title: reader.meta.title,
      pages: reader.meta.pages,
      typeset: Boolean(reader.meta.text),
      source: reader.meta.source
    }
  })
  // A PDF book is its own pages: no typeset text, one page from the fixture.
  expect(meta).toMatchObject({ title: '手册', pages: 1, typeset: false })
  expect(meta.source).toMatch(/:f1-/)
  await screenshot(info.outputPath('article-view-local-pdf.png'))
})

test('pressing the selected “文字” filter opens Folio’s 3D shelf and picks books through the app', async ({}, info) => {
  test.setTimeout(testTimeout(360000))
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeArticle = true
  })
  const { accountId, ids } = await prepareQueue(2)
  await useDoublePageText()
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  const article = page.locator('.article-view.folio-view')
  await expect(article).toBeVisible()
  const folioFrame = () =>
    page.frames().find((candidate) => /\/folio\/index\.html/.test(candidate.url()))
  const readerAt = (wanted: string) =>
    expect
      .poll(
        async () => {
          const frame = folioFrame()
          if (!frame) return false
          return frame
            .evaluate((title) => {
              const reader = (window as any).folio?.reader
              return Boolean(
                reader &&
                reader.isOpen &&
                reader.phase === 'reading' &&
                reader.meta?.title === title &&
                reader.meta?.pages > 4
              )
            }, wanted)
            .catch(() => false)
        },
        { timeout: 120000, intervals: [250, 500, 1000] }
      )
      .toBe(true)
  const title = (await invoke('snapshot')).data.playback.work.title
  await readerAt(title)
  const frame = folioFrame()!
  // Back to the list: Folio puts the book back on its shelf in the background.
  await frame.locator('#rb-close').click()
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeVisible()
  // The “文字” filter: first press selects it, the second press opens the 3D shelf.
  const textFilter = page.locator('.filter-bar .segmented button', { hasText: '文字' })
  await textFilter.click()
  await expect(textFilter).toHaveAttribute('aria-pressed', 'true')
  await textFilter.click()
  await expect(article).toHaveClass(/is-shelf/)
  await expect(article).toBeVisible()
  const back = page.locator('.folio-shelf-back')
  await expect(back).toBeVisible()
  await expect(page.locator('.folio-shelf-empty')).toHaveCount(0)
  await expect.poll(() => frame.evaluate(() => document.body.dataset.mode)).toBe('shelf')
  // Folio's own top bar stays (all books / search / arrange / light / settings); only
  // “Add books” is dropped outside a local-media drawer, and the empty-shelf placeholder
  // stays hidden behind the app's own notice.
  await expect(frame.locator('#bar')).toBeVisible()
  await expect(frame.locator('#now-btn')).toBeVisible()
  await expect(frame.locator('#find-btn')).toBeVisible()
  await expect(frame.locator('#sort-btn')).toBeVisible()
  await expect(frame.locator('#light-btn')).toBeVisible()
  await expect(frame.locator('#settings-btn')).toBeVisible()
  await expect(frame.locator('#add-btn')).toBeHidden()
  await expect(frame.locator('#empty')).toBeHidden()
  // The books read so far stand on the shelf; the one just read faces out.
  const shelf = await frame.evaluate(() => {
    const app = (window as any).folio
    return {
      count: app.shelf.entries.length,
      titles: app.shelf.entries.map((entry: any) => entry.meta.title)
    }
  })
  expect(shelf.count).toBeGreaterThanOrEqual(1)
  expect(shelf.titles).toContain(title)
  await screenshot(info.outputPath('article-view-shelf.png'))
  // Picking the book on the shelf lifts it off the shelf right there in Folio
  // (the app only switches its queue behind it, no jump back to the list).
  const openedOnShelf = await frame.evaluate(() => {
    const app = (window as any).folio
    app.openSelected()
    return app.reader.isOpen || !!app.pending
  })
  expect(openedOnShelf).toBe(true)
  await expect(page.locator('.article-view.is-shelf')).toHaveCount(0)
  await expect(back).toHaveCount(0)
  await expect(article).toBeVisible()
  await readerAt(title)
  // Back in the list, the shelf opens again on the selected filter and the
  // app's own bar takes it away, returning to the list.
  await frame.locator('#rb-close').click()
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeVisible()
  await textFilter.click()
  await expect(article).toHaveClass(/is-shelf/)
  await expect(back).toBeVisible()
  await back.click()
  await expect(back).toHaveCount(0)
  await expect(article).toHaveCount(0)
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeVisible()
  // A drawer's shelf stands only that drawer's books: read the other work too
  // (both books are now in Folio's library), then open a drawer holding only the first.
  const secondTitle = title === '队列作品 1' ? '队列作品 2' : '队列作品 1'
  const titleId = ids[title === '队列作品 1' ? 0 : 1]
  await page.locator('.work-card', { hasText: secondTitle }).click()
  await expect(article).toBeVisible()
  await readerAt(secondTitle)
  await frame.locator('#rb-close').click()
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeVisible()
  const folder = (await invoke('favoriteFolderCreateLocal', { accountId, title: '仅第一本', private: true })).data
  expect((await invoke('favoriteFolderAddWorks', { accountId, addFolderIds: [folder.id], workIds: [titleId] })).ok).toBe(
    true
  )
  expect((await invoke('favoriteDrawerCreate', { accountId, title: '仅第一本', folderId: folder.id })).ok).toBe(true)
  await page.getByRole('button', { name: '收藏柜', exact: true }).click()
  const drawerCard = page.getByRole('button', { name: '打开抽屉 仅第一本', exact: true })
  await expect(drawerCard).toBeVisible()
  await drawerCard.click()
  const drawerText = page.locator('.cabinet-filter-bar .segmented button', { hasText: '文字' })
  await expect(drawerText).toBeVisible()
  // A text-only drawer shows only the “文字” block, which is already highlighted.
  await expect(page.locator('.cabinet-filter-bar .segmented button')).toHaveCount(1)
  await drawerText.click()
  await expect(drawerText).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.work-card')).toHaveCount(1)
  await drawerText.click()
  await expect(page.locator('.article-view.is-shelf')).toBeVisible()
  await expect(page.locator('.folio-shelf-back')).toBeVisible()
  await expect.poll(() => frame.evaluate(() => document.body.dataset.mode)).toBe('shelf')
  // A cloud folder's drawer is not a local-media drawer: no “Add books” on its shelf.
  await expect(frame.locator('#add-btn')).toBeHidden()
  await expect(frame.locator('#sort-btn')).toBeVisible()
  const drawerShelf = await frame.evaluate(() => {
    const app = (window as any).folio
    return {
      library: app.metas.map((meta: any) => meta.title),
      titles: app.shelf.entries.map((entry: any) => entry.meta.title)
    }
  })
  expect(drawerShelf.library).toEqual(expect.arrayContaining([title, secondTitle]))
  expect(drawerShelf.titles).toEqual([title])
  await page.locator('.folio-shelf-back').click()
  await expect(page.locator('.article-view.is-shelf')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '仅第一本', exact: true })).toBeVisible()
  await expect(page.locator('.work-card')).toHaveCount(1)
  // A favorite folder's shelf is scoped the same way: “仅第一本” holds only the
  // first work, so its 文字 shelf stands only that book, never the other one.
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await chooseOption('收藏夹筛选', '仅第一本 · 1')
  const favoriteText = page.locator('.filter-bar .segmented button', { hasText: '文字' })
  await expect(favoriteText).toBeVisible()
  await favoriteText.click()
  await favoriteText.click()
  await expect(page.locator('.article-view.is-shelf')).toBeVisible()
  await expect.poll(() => frame.evaluate(() => document.body.dataset.mode)).toBe('shelf')
  const favoriteShelf = await frame.evaluate(() => {
    const app = (window as any).folio
    return app.shelf.entries.map((entry: any) => entry.meta.title)
  })
  expect(favoriteShelf).toEqual([title])
  await page.locator('.folio-shelf-back').click()
  await expect(page.locator('.article-view.is-shelf')).toHaveCount(0)
})

test('unloads the Folio reader after leaving a text work and loads it again on demand', async () => {
  test.setTimeout(testTimeout(240000))
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeArticle = true
  })
  await prepareQueue(1)
  await useDoublePageText()
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  const article = page.locator('.article-view.folio-view')
  await expect(article).toBeVisible()
  const folioFrame = () =>
    page.frames().find((candidate) => /\/folio\/index\.html/.test(candidate.url()))
  const reading = async () => {
    const frame = folioFrame()
    if (!frame) return false
    return frame
      .evaluate(() => {
        const reader = (window as any).folio?.reader
        return Boolean(reader && reader.isOpen && reader.phase === 'reading')
      })
      .catch(() => false)
  }
  await expect.poll(reading, { timeout: 120000, intervals: [250, 500, 1000] }).toBe(true)
  const frame = folioFrame()!
  await frame.locator('#rb-close').click()
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toBeVisible()
  await expect(page.locator('iframe.folio-frame')).toHaveCount(1)
  // Left the reader: after its idle window the iframe (and its WebGL scene) is unloaded.
  await expect(page.locator('iframe.folio-frame')).toHaveCount(0, { timeout: 45000 })
  // Opening a text work again mounts a fresh reader and opens the book.
  await page.getByRole('button', { name: '顺序播放', exact: true }).click()
  await expect(page.locator('iframe.folio-frame')).toHaveCount(1)
  await expect.poll(reading, { timeout: 120000, intervals: [250, 500, 1000] }).toBe(true)
})
