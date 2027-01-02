/**
 * S3 Douyin parse/policy oracle: replay the shared scenario against the TS
 * specification and emit one JSON line per step. Compare with:
 *   cargo run -q -p mylike-douyin --example oracle_replay -- \
 *     crates/douyin/tests/fixtures/s3-scenario.json
 */
import JSONbigFactory from 'json-bigint'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { AppError } from '../../src/main/errors'
import {
  parseCommentPage,
  parseDanmaku,
  parseFavoriteFolder,
  parseFavoriteFolders,
  parseFavoriteState,
  parseFavoritesPage,
  parseIdentity,
  parseLikeState,
  parseLikedPage,
  parseMedia,
  parseMixList,
  parseMixPage,
  parseResponse,
  parseUnlikeResult,
  parseWork,
  parseWorkMix,
  parseWriteResult,
  numericId,
  safeMediaUrl
} from '../../src/main/douyin/parse'
import {
  assertBusinessResponse,
  assertDetailResponse,
  bareEnvelope,
  collectionRead,
  commentRead,
  contentRead,
  failureResponseType,
  failureRule
} from '../../src/main/douyin/response-policy'
import { responseSummary } from '../../src/main/douyin/response-summary'
import { isDouyinHost, parseMixLink } from '../../src/main/douyin/mix-link'

const JSONbig = JSONbigFactory({ storeAsString: true, protoAction: 'error', constructorAction: 'error' })
const scenarioPath = resolve(
  __dirname,
  '../../../desktop-rs/crates/douyin/tests/fixtures',
  process.env.ORACLE_SCENARIO ?? 's3-scenario.json'
)
const outputPath = process.env.ORACLE_OUT
  ? resolve(process.env.ORACLE_OUT)
  : resolve(__dirname, '../../../desktop-rs/crates/douyin/tests/fixtures/s3-ts-output.jsonl')

type Obj = Record<string, any>

function errorValue(error: unknown): Obj {
  if (error instanceof AppError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.rule ? { rule: error.rule } : {}),
        ...(error.retryAt !== undefined ? { retryAt: error.retryAt } : {})
      }
    }
  }
  return { ok: false, error: { code: 'INTERNAL_ERROR', message: String(error) } }
}

function runStep(fn: string, args: any[]): Obj {
  const allow = (options: any) => options?.allowEmpty === true
  const context = (value: any) => ({ ...(value ?? {}) })
  try {
    let data: any
    switch (fn) {
      case 'parseResponse':
        data = parseResponse(args[0], args[1], context(args[2]))
        break
      case 'parseWork':
        data = parseWork(args[0])
        break
      case 'parseLikedPage':
        data = parseLikedPage(args[0], { allowEmpty: allow(args[1]) })
        break
      case 'parseFavoritesPage':
        data = parseFavoritesPage(args[0], { allowEmpty: allow(args[1]) })
        break
      case 'parseFavoriteFolders':
        data = parseFavoriteFolders(args[0], { allowEmpty: allow(args[1]) })
        break
      case 'parseFavoriteFolder':
        data = parseFavoriteFolder(args[0])
        break
      case 'parseMixList':
        data = parseMixList(args[0], { allowEmpty: allow(args[1]) })
        break
      case 'parseMixPage':
        data = parseMixPage(args[0], args[1], { allowEmpty: allow(args[2]) })
        break
      case 'parseWorkMix':
        data = parseWorkMix(args[0], args[1])
        break
      case 'parseIdentity':
        data = parseIdentity(args[0])
        break
      case 'parseFavoriteState':
        data = parseFavoriteState(args[0], args[1])
        break
      case 'parseLikeState':
        data = parseLikeState(args[0], args[1])
        break
      case 'parseUnlikeResult':
        data = parseUnlikeResult(args[0])
        break
      case 'parseWriteResult':
        data = parseWriteResult(args[0])
        break
      case 'parseCommentPage':
        data = parseCommentPage(args[0], args[1], args[2])
        break
      case 'parseDanmaku':
        data = parseDanmaku(args[0], args[1], args[2], args[3])
        break
      case 'parseMedia':
        data = parseMedia(args[0])
        break
      case 'numericId':
        data = numericId(args[0])
        break
      case 'safeMediaUrl':
        data = safeMediaUrl(args[0])
        break
      case 'assertBusinessResponse':
        assertBusinessResponse(args[0], context(args[1]))
        data = null
        break
      case 'assertDetailResponse':
        assertDetailResponse(args[0], args[1])
        data = null
        break
      case 'failureRule': {
        const input = args[0] ?? {}
        const error = new AppError(input.code ?? '', input.message ?? '', input.rule, input.retryAt)
        data = failureRule(error) ?? null
        break
      }
      case 'failureResponseType':
        data = failureResponseType(args[0]) ?? null
        break
      case 'bareEnvelope':
        data = bareEnvelope(args[0], args[1])
        break
      case 'contentRead':
        data = contentRead(args[0])
        break
      case 'commentRead':
        data = commentRead(args[0])
        break
      case 'collectionRead':
        data = collectionRead(args[0])
        break
      case 'responseSummary':
        data = responseSummary(...(args as [string, number, string?]))
        break
      case 'parseMixLink':
        data = parseMixLink(args[0])
        break
      case 'isDouyinHost':
        data = isDouyinHost(args[0])
        break
      default:
        throw new Error(`unknown oracle fn ${fn}`)
    }
    return { ok: true, data: data === undefined ? null : data }
  } catch (error) {
    return errorValue(error)
  }
}

it('runs the shared S3 scenario against the TS specification', () => {
  const scenario = JSONbig.parse(readFileSync(scenarioPath, 'utf8')) as { steps: [string, any[]][] }
  const lines = scenario.steps.map(([fn, args]) => JSON.stringify(runStep(fn, args)))
  writeFileSync(outputPath, `${lines.join('\n')}\n`)
  expect(lines.length).toBe(scenario.steps.length)
})
