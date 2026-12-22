import { useState, type Dispatch, type SetStateAction } from 'react'

import {
  Activity,
  Archive,
  LayoutDashboard,
  Library,
  Bookmark,
  Plus,
  Settings2,
  Sun,
  Moon,
  CircleHelp,
  BookOpen,
  PanelLeftClose,
  Pencil,
  Trash2,
  LogOut
} from 'lucide-react'
import type { Account, Snapshot } from '../../shared/contracts'
import { call, type Tab, type Perform } from './api'
import { Select } from './Select'
import { accountLabel } from '../../shared/account-label'
import { AccountManagementDialog } from './AccountManagementDialog'
import { ConfirmDialog } from './ConfirmDialog'
import { BrandMark, GitHubMark } from './BrandMark'
import { CoverImage } from './CoverImage'

type Props = {
  snapshot: Snapshot | null
  tab: Tab
  setTab: Dispatch<SetStateAction<Tab>>
  back: () => Promise<void>
  busy: boolean
  account: Account | undefined
  setAdding: Dispatch<SetStateAction<boolean>>
  perform: Perform
  collapsed: boolean
  onCollapse: () => void
  onExpand: () => void
  notice: (message: string) => void
}
export function Sidebar({
  snapshot,
  tab,
  setTab,
  back,
  busy,
  account,
  setAdding,
  perform,
  collapsed,
  onCollapse,
  onExpand,
  notice
}: Props) {
  const [manage, setManage] = useState<'rename' | 'remove' | 'logout' | null>(null),
    [error, setError] = useState('')
  const taskRunning =
    snapshot?.collection?.status === 'running' ||
    !!snapshot?.collectionActivity ||
    snapshot?.favorites?.status === 'running' ||
    !!snapshot?.favoritesActivity ||
    snapshot?.unlike?.status === 'running'
  return (
    <aside className="sidebar">
      <div className="brand">
        <BrandMark />
        <span>MyLike</span>
        <button className="sidebar-toggle" aria-label="收起侧边栏" title="收起侧边栏" onClick={onCollapse}>
          <PanelLeftClose size={16} />
        </button>
      </div>
      <nav>
        {(
          [
            { id: 'dashboard', icon: LayoutDashboard, text: '仪表盘' },
            { id: 'library', icon: Library, text: '喜欢' },
            { id: 'favorites', icon: Bookmark, text: '收藏' },
            { id: 'cabinets', icon: Archive, text: '收藏柜' },
            { id: 'tasks', icon: Activity, text: '连接与任务' },
            { id: 'settings', icon: Settings2, text: '设置' }
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            className={tab === item.id ? 'nav-item active' : 'nav-item'}
            aria-current={tab === item.id ? 'page' : undefined}
            aria-label={item.text}
            title={collapsed ? item.text : undefined}
            onClick={() => {
              void back().then(() => setTab(item.id))
            }}
          >
            <item.icon size={18} />
            <span className="nav-text">{item.text}</span>
            {item.id === 'tasks' && taskRunning && (
              <span className="activity-dot" title="任务进行中" aria-hidden="true" />
            )}
          </button>
        ))}
      </nav>
      <div className="sidebar-account-area">
        <button
          className="sidebar-utility sidebar-theme"
          aria-label={collapsed ? (snapshot?.theme === 'dark' ? '白天模式' : '黑夜模式') : '切换主题'}
          title={collapsed ? (snapshot?.theme === 'dark' ? '白天模式' : '黑夜模式') : undefined}
          disabled={!snapshot}
          onClick={() =>
            void perform('切换主题', () =>
              call(
                window.mylike.invoke('theme', {
                  theme: snapshot?.theme === 'dark' ? 'light' : 'dark'
                })
              )
            )
          }
        >
          {snapshot?.theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
          <span className="sidebar-utility-text">{snapshot?.theme === 'dark' ? '白天模式' : '黑夜模式'}</span>
        </button>
        {(
          [
            { id: 'faq', text: '常见问题', icon: CircleHelp },
            { id: 'guide', text: '使用教程', icon: BookOpen }
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            className={`sidebar-utility${tab === item.id ? ' active' : ''}`}
            aria-label={item.text}
            title={collapsed ? item.text : undefined}
            onClick={() => void back().then(() => setTab(item.id))}
          >
            <item.icon size={17} />
            <span className="sidebar-utility-text">{item.text}</span>
          </button>
        ))}
        <button
          className="sidebar-utility"
          aria-label="打开项目地址"
          title={collapsed ? '项目地址' : undefined}
          onClick={() => void perform('打开项目地址', () => call(window.mylike.invoke('openProject', {})))}
        >
          <GitHubMark />
          <span className="sidebar-utility-text">项目地址</span>
        </button>
        <div className="account-section">
          <div className="section-label">
            <span className="section-label-text">抖音账号</span>
            <span className="account-actions">
              {account && (
                <>
                  <button
                    aria-label="修改账号名称"
                    title="修改账号名称"
                    disabled={busy}
                    onClick={() => {
                      setError('')
                      setManage('rename')
                    }}
                  >
                    <Pencil size={14} />
                  </button>
                  <button
                    aria-label="退出当前登录"
                    title="退出当前登录"
                    disabled={busy}
                    onClick={() => {
                      setError('')
                      setManage('logout')
                    }}
                  >
                    <LogOut size={14} />
                  </button>
                  <button
                    aria-label="删除账号及本地数据"
                    title="删除当前账号"
                    disabled={busy}
                    onClick={() => {
                      setError('')
                      setManage('remove')
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </>
              )}
              <button aria-label="添加账号" title="添加账号" onClick={() => setAdding(true)} disabled={busy}>
                <Plus size={16} />
              </button>
            </span>
          </div>
          {account ? (
            <>
              {collapsed ? (
                <button
                  className="account-avatar"
                  aria-label={`当前账号 ${accountLabel(account)}`}
                  title="展开侧边栏"
                  onClick={onExpand}
                >
                  <CoverImage url={account.avatarUrl} size={18} fallback={account.name.slice(0, 1)} />
                </button>
              ) : (
                <div className="account-avatar">
                  <CoverImage url={account.avatarUrl} size={18} fallback={account.name.slice(0, 1)} />
                </div>
              )}
              <Select
                label="当前账号"
                disabled={busy}
                value={account.id}
                options={
                  snapshot?.accounts.map((a) => ({
                    value: a.id,
                    label: accountLabel(a)
                  })) ?? []
                }
                onChange={(nextId) => {
                  void perform('切换账号', async () => {
                    await back()
                    return call(window.mylike.invoke('switchAccount', { accountId: nextId }))
                  })
                }}
              />
            </>
          ) : (
            <button
              className="account-empty"
              aria-label={collapsed ? '添加第一个账号' : undefined}
              title={collapsed ? '添加第一个账号' : undefined}
              onClick={() => setAdding(true)}
            >
              <Plus size={17} />
              <span className="account-empty-text">添加第一个账号</span>
            </button>
          )}
        </div>
      </div>
      {(manage === 'rename' || manage === 'remove') && account && (
        <AccountManagementDialog
          key={account.id + manage}
          account={account}
          mode={manage}
          busy={busy}
          perform={perform}
          close={() => setManage(null)}
          beforeRemove={back}
        />
      )}
      {manage === 'logout' && account && (
        <ConfirmDialog
          title="退出当前登录"
          busy={busy}
          cancel={() => setManage(null)}
          confirmLabel="确认退出登录"
          confirm={() =>
            void perform('清理登录会话', async () => {
              try {
                await call(window.mylike.invoke('logoutAccount', { accountId: account.id }))
                setManage(null)
                notice('当前账号登录会话已清理，本地内容保留。')
              } catch (error) {
                setError(error instanceof Error ? error.message : '账号操作未完成。')
                throw error
              }
            })
          }
        >
          <p>
            将停止“{account.name}
            ”的页面请求并关闭抖音窗口，清理其登录会话。本地内容保留，下次连接时需要重新登录。
          </p>
          {error && (
            <p className="task-error" role="alert">
              {error}
            </p>
          )}
        </ConfirmDialog>
      )}
    </aside>
  )
}
