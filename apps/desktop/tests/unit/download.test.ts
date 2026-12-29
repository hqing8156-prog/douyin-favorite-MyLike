import { expect, it } from 'vitest'
import { downloadProgressFraction } from '../../src/shared/download'

const work = { accountId: '00000000-0000-4000-8000-000000000000', workId: '7234567890123456789' }

it('measures a video by received bytes against its content length', () => {
  expect(
    downloadProgressFraction({ ...work, current: 1, total: 1, receivedBytes: 50, totalBytes: 200 })
  ).toBe(0.25)
})

it('adds the current item fraction on top of completed gallery images', () => {
  expect(
    downloadProgressFraction({ ...work, current: 2, total: 4, receivedBytes: 50, totalBytes: 100 })
  ).toBe(0.375)
})

it('falls back to the completed item count when the current size is unknown', () => {
  expect(
    downloadProgressFraction({ ...work, current: 3, total: 4, receivedBytes: 100, totalBytes: null })
  ).toBe(0.5)
})

it('returns null when nothing measurable has been transferred yet', () => {
  expect(
    downloadProgressFraction({ ...work, current: 1, total: 2, receivedBytes: 0, totalBytes: null })
  ).toBeNull()
})

it('caps the fraction at 100%', () => {
  expect(
    downloadProgressFraction({ ...work, current: 2, total: 2, receivedBytes: 300, totalBytes: 200 })
  ).toBe(1)
})

it('prefers the fraction reported directly by the exporter', () => {
  expect(
    downloadProgressFraction({
      ...work,
      current: 1,
      total: 1,
      receivedBytes: 0,
      totalBytes: null,
      fraction: 0.42
    })
  ).toBe(0.42)
  expect(
    downloadProgressFraction({
      ...work,
      current: 1,
      total: 1,
      receivedBytes: 0,
      totalBytes: null,
      fraction: 1.7
    })
  ).toBe(1)
})
