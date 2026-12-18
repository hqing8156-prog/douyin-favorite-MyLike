import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('zoom shortcuts step through the persisted levels', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'mylike-zoom-check-'))
  const app = await electron.launch({
    args: [process.cwd()],
    env: { ...process.env, MYLIKE_HEADLESS: '1', MYLIKE_USER_DATA: profile }
  })
  try {
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await expect(page.getByRole('heading', { name: '喜欢的内容' })).toBeVisible()
    const factor = () =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getZoomFactor())
    const storedZoom = async () =>
      (await page.evaluate(() => (window as any).mylike.invoke('snapshot', {}) as Promise<any>)).data
        .appPreferences.zoom
    const send = (keyCode: string, modifiers: string[] = ['control']) =>
      app.evaluate(
        ({ BrowserWindow }, { keyCode, modifiers }) => {
          const wc = BrowserWindow.getAllWindows()[0]!.webContents
          wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers } as any)
          wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers } as any)
        },
        { keyCode, modifiers }
      )

    expect(await factor()).toBeCloseTo(1)

    await send('=')
    await expect.poll(factor).toBeCloseTo(1.1)
    await expect.poll(storedZoom).toBe(1.1)

    await send('=', ['control', 'shift'])
    await expect.poll(factor).toBeCloseTo(1.25)

    await send('numadd')
    await expect.poll(factor).toBeCloseTo(1.5)
    await send('=')
    await expect.poll(storedZoom).toBe(1.5)

    await send('-')
    await expect.poll(factor).toBeCloseTo(1.25)
    await expect.poll(storedZoom).toBe(1.25)
    await send('numsub')
    await expect.poll(factor).toBeCloseTo(1.1)

    await send('0')
    await expect.poll(factor).toBeCloseTo(1)
    await expect.poll(storedZoom).toBe(1)

    await send('-')
    await send('-')
    await expect.poll(factor).toBeCloseTo(0.9)
    await send('-')
    await expect.poll(storedZoom).toBe(0.9)
  } finally {
    await app.close()
    rmSync(profile, { recursive: true, force: true })
  }
})
