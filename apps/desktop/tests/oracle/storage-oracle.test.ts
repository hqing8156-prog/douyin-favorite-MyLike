/**
 * S2 storage oracle: replay the shared scenario against the TS `Store` and emit
 * one JSON line per step. Compare with:
 *   cargo run -p mylike-storage --example oracle_replay -- <rust-db> ../../desktop-rs/crates/storage/tests/fixtures/s2-scenario.json
 * Set ORACLE_OUT to write the TS output to a file for diffing.
 */
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { Store } from '../../src/main/storage/database'
import { AppError } from '../../src/main/errors'

const scenarioPath = resolve(
  __dirname,
  '../../../desktop-rs/crates/storage/tests/fixtures',
  process.env.ORACLE_SCENARIO ?? 's2-scenario.json'
)
const dir = mkdtempSync(join(tmpdir(), 'mylike-oracle-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

it('runs the shared S2 scenario against the TS Store', () => {
  const scenario = JSON.parse(require('node:fs').readFileSync(scenarioPath, 'utf8')) as {
    steps: [string, unknown][]
  }
  const store = new Store(join(dir, 'oracle.sqlite'))
  const lines: string[] = []
  const results: unknown[] = []
  const resolve = (value: any): any => {
    if (Array.isArray(value)) return value.map(resolve)
    if (value && typeof value === 'object') {
      if (typeof value.$ref === 'string') {
        const [index, ...path] = value.$ref.split('.')
        let cursor: any = results[Number(index)]
        for (const key of path) cursor = cursor?.[key]
        return cursor === undefined ? null : cursor
      }
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value)) out[k] = resolve(v)
      return out
    }
    return value
  }
  const withDefaults = (method: string, input: any) => {
    if (!['query', 'matchingIds', 'libraryOverview'].includes(method)) return input
    return {
      search: '',
      mediaType: 'all',
      year: null,
      month: null,
      sort: 'published',
      direction: 'desc',
      ...(method === 'query' ? { offset: 0, limit: 60 } : {}),
      ...input
    }
  }
  for (const [method, rawStep] of scenario.steps) {
    const rawInput = resolve(rawStep)
    const input = withDefaults(method, rawInput)
    let line: unknown
    try {
      line = { method, ok: true, data: store.call(method as never, input as never) }
    } catch (error) {
      if (process.env.ORACLE_DEBUG && lines.length === 14) console.error(error)
      const e = error as AppError
      line = {
        method,
        ok: false,
        error:
          e instanceof AppError
            ? { code: e.code, message: e.message }
            : {
                code: 'STORAGE_ERROR',
                message: '数据库操作失败，原数据已保留，请检查磁盘与文件权限。'
              }
      }
    }
    lines.push(JSON.stringify(line))
    results.push(line.ok ? line.data : null)
  }
  store.call('close', undefined as never)
  if (process.env.ORACLE_KEEP_DB) copyFileSync(join(dir, 'oracle.sqlite'), process.env.ORACLE_KEEP_DB)
  const out = lines.join('\n') + '\n'
  if (process.env.ORACLE_OUT) writeFileSync(process.env.ORACLE_OUT, out)
  expect(lines.length).toBe(scenario.steps.length)
})

it('opens a database created by the Rust storage', () => {
  const rustDb = process.env.ORACLE_RUST_DB
  if (!rustDb) return
  const store = new Store(rustDb)
  const accounts = store.call('accounts', undefined as never) as { id: string; name: string }[]
  expect(accounts.some((a) => a.name === '改名')).toBe(true)
  const page = store.call('query', {
    accountId: '11111111-1111-4111-8111-111111111111',
    search: '', mediaType: 'all', year: null, month: null, sort: 'published', direction: 'desc', offset: 0, limit: 60
  } as never) as { total: number }
  expect(page.total).toBe(2)
})
