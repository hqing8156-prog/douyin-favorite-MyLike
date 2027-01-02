import { defineConfig } from '@playwright/test'
import { testTimeout } from './tests/helpers/test-timeout'

// Electron 宿主（IDE、代理终端等）可能把 ELECTRON_RUN_AS_NODE=1 / NODE_OPTIONS
// 注入子进程环境；被 Playwright 启动的 Electron 继承后会以 Node 模式运行并报
// bad option: --remote-debugging-port=0。在加载配置时清掉，让测试进程树里的
// Electron 始终以桌面应用方式启动；普通终端里这两个变量本就不存在，删除无副作用。
delete process.env.ELECTRON_RUN_AS_NODE
delete process.env.NODE_OPTIONS

export default defineConfig({
  testDir: './tests/e2e',
  workers: 1,
  timeout: testTimeout(45_000),
  expect: { timeout: process.env.CI ? 30_000 : 10_000 },
  reporter: 'list'
})
