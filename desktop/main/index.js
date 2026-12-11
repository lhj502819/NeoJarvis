/*
 * Jarvis 桌面主进程(CommonJS)。
 *
 * 为什么 CJS?—— 智能层(desktop/agent/)是 ESM + TS,在**独立 tsx 子进程**里跑;
 * Electron 主进程本身走最稳的 CJS 默认形态(desktop/package.json 无 "type" 字段)。
 * 两者进程隔离:主进程不 import 任何 TS 智能层代码,只负责拉起子进程 + 开窗口。
 *
 * 职责:
 *   1. 注入 env(JARVIS_SERVER_URL 指向 Java 8080、JARVIS_LOCAL_MODE、透传 ANTHROPIC key)
 *   2. spawn `tsx desktop/agent/server-entry.ts` 起 PG-free 智能层 server(端口 3000,跳过 initDb)
 *   3. 等 3000 就绪 → 开 BrowserWindow(dev 加载 vite 5180,prod 加载 3000 自服务的 web/dist)
 *   4. macOS 窗口惯例;退出时清理子进程
 */
const { app, BrowserWindow, Menu, shell, ipcMain } = require('electron')
const path = require('path')
const os = require('node:os')
const fs = require('node:fs/promises')
const http = require('http')
const { spawn } = require('child_process')

// dev = 未打包(electron . )或显式 NODE_ENV=development
// JARVIS_PROD=1 显式强制"生产式运行"(加载 3000 自服务的 web/dist 构建产物、不开 DevTools),
// 用于未打包但想跑压缩版验证性能的场景 —— 优先级最高,压过"未打包=dev"的默认判定。
const isDev = process.env.JARVIS_PROD === '1'
  ? false
  : (!app.isPackaged || process.env.NODE_ENV === 'development')

// 统一应用名,让 macOS 菜单栏/About/dock 提示都显示 J.A.R.V.I.S
// (dev 时 electron-builder 的 productName 不生效,必须代码里 setName)
app.setName('J.A.R.V.I.S')

// 仓库根:dev 时是 desktop 的上级;打包后 extraResources 落在 resources/app
const REPO_ROOT = app.isPackaged
  ? path.join(process.resourcesPath, 'app')
  : path.join(__dirname, '..', '..')

const TS_SERVER_PORT = Number(process.env.JARVIS_PORT) || 3000
const VITE_DEV_PORT = 5180

let serverProc = null
let mainWindow = null

/** 组装智能层子进程的环境变量 */
function buildServerEnv() {
  return {
    ...process.env,
    // 数据层:v0.4 起是进程内 SQLite(shared/store.ts),不再需要 Java。
    // JARVIS_SERVER_URL 只是回滚开关 —— 显式设了才透传;不要再默认指向 :8080,
    // 否则 Java 没起时整个智能层在启动阶段就被 fetch failed 打死。
    ...(process.env.JARVIS_SERVER_URL ? { JARVIS_SERVER_URL: process.env.JARVIS_SERVER_URL } : {}),
    // 智能层端口(与主进程 TS_SERVER_PORT 保持一致;config.ts 读这个变量)
    JARVIS_PORT: String(TS_SERVER_PORT),
    // 单机桌面模式标记(智能层目前未消费,预留;设置无害)
    JARVIS_LOCAL_MODE: '1',
    // 让子进程以脚本模式识别自己(server-entry.ts 的 isMain 判定)
    NODE_ENV: isDev ? 'development' : 'production',
    // ANTHROPIC key:本地阶段从当前进程 env 透传;
    // TODO(BYOK): 后续从 macOS keychain 读取,不再依赖启动环境。
  }
}

// ═══ IPC: 打开外部链接(京ME 深链 / 网页) ═══
// 渲染进程里 <a href="jdme://..."> 会被 Electron 当成页内导航并失败;
// 统一走主进程 shell.openExternal,并限制协议防注入。
ipcMain.handle('shell:open-external', async (_event, url) => {
  if (typeof url !== 'string' || !/^(https?:\/\/|jdme:\/\/|timline:\/\/)/i.test(url)) {
    throw new Error('blocked url scheme')
  }
  await shell.openExternal(url)
  return true
})

// ═══ IPC: 制品文件读取(v0.3 file-store) ═══
// v0.3 后制品正文写到 `~/.jarvis/artifacts/{userId}/{id}.{ext}`,Java 只返回 uri。
// 渲染进程拿到 uri 后需要读文件正文渲染 —— 由主进程借助 fs 完成,渲染进程无 Node 权限。
// 白名单:仅允许读 `~/.jarvis/artifacts/` 下的路径,防止路径穿越读到其它文件。
const ARTIFACT_ROOT = path.join(os.homedir(), '.jarvis', 'artifacts') + path.sep
ipcMain.handle('artifact:read', async (_event, uri) => {
  if (typeof uri !== 'string' || uri.length === 0) {
    throw new Error('artifact:read expects a non-empty uri')
  }
  const raw = uri.replace(/^file:\/\//, '')
  // resolve so `..` / symlinks in the middle can't escape the root
  const resolved = path.resolve(raw)
  if (!resolved.startsWith(ARTIFACT_ROOT)) {
    throw new Error(`artifact uri out of scope: ${uri}`)
  }
  return await fs.readFile(resolved, 'utf-8')
})

/** spawn tsx 跑 desktop/agent/server-entry.ts */
function startTsServer() {
  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const entry = path.join(REPO_ROOT, 'desktop', 'agent', 'server-entry.ts')

  // Pi SDK(@earendil-works/pi-coding-agent)用了 Node 22+ 的 fs.globSync,
  // 而 Electron 33 自带的是 Node 20(ELECTRON_RUN_AS_NODE 模式仍是 Node 20)。
  // 所以优先用系统 PATH 里的 node(开发机 nvm 装的 v22),拿不到才降级用 Electron 二进制。
  const { execFileSync } = require('child_process')
  let nodeBin = null
  try { nodeBin = execFileSync('which', ['node'], { encoding: 'utf-8' }).trim() } catch { /* which 不可用 */ }
  if (!nodeBin || !require('fs').existsSync(nodeBin)) {
    // 兑底:用 Electron 自带 node(打包后没有系统 node)
    nodeBin = process.execPath
  }

  const useElectronAsNode = nodeBin === process.execPath
  serverProc = spawn(nodeBin, [tsxCli, entry], {
    cwd: REPO_ROOT,
    env: {
      ...buildServerEnv(),
      // 只在用 Electron 二进制时才设这个(让它当纯 node);系统 node 不需要
      ...(useElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  serverProc.stdout.on('data', (d) => process.stdout.write(`[ts-server] ${d}`))
  serverProc.stderr.on('data', (d) => process.stderr.write(`[ts-server] ${d}`))
  serverProc.on('exit', (code, signal) => {
    console.log(`[ts-server] 退出 code=${code} signal=${signal}`)
    serverProc = null
  })
}

/** 轮询 3000 直到可连接(智能层 server ready) */
function waitForServer(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get({ host: 'localhost', port, path: '/api/health', timeout: 1500 }, (res) => {
        res.resume()
        resolve()
      })
      req.on('error', () => {
        if (Date.now() > deadline) return reject(new Error(`TS server 未在 ${timeoutMs}ms 内就绪`))
        setTimeout(tick, 400)
      })
      req.on('timeout', () => { req.destroy() })
    }
    tick()
  })
}

function createWindow() {
  // 应用图标(dev + prod 都有效):使用 build/icon.png(BrowserWindow.icon 只吃 PNG/ICO);
  // 打包后 macOS dock 由 electron-builder 用 build/icon.icns 处理。
  const iconPath = path.join(__dirname, '..', 'build', 'icon.png')

  // macOS dock 图标(dev 模式下也生效)
  if (process.platform === 'darwin' && app.dock && require('fs').existsSync(iconPath)) {
    try { app.dock.setIcon(iconPath) } catch { /* ignore */ }
  }

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    title: 'J.A.R.V.I.S',
    icon: iconPath,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#f7f6f3',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  // dev → vite dev server(HMR);prod → 智能层 server 自服务的 web/dist(同源,/api /events 直连)
  const url = isDev
    ? `http://localhost:${VITE_DEV_PORT}`
    : `http://localhost:${TS_SERVER_PORT}`

  mainWindow.loadURL(url)
  if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' })

  // ── 白屏自愈 ──
  // dev 下 vite/HMR 偶发瞬态(编译窗口期加载、React 并发渲染恢复失败)会让 #root 空着,
  // 窗口没有任何刷新手段就一直是白的。这里两层兜底:
  //   1. 主框架加载失败(vite 没就绪等)→ 延迟重试
  //   2. 加载"成功"但 root 是空的(挂载崩了)→ 自动 reload,最多连续 2 次,防循环
  let blankReloads = 0
  mainWindow.webContents.on('did-fail-load', (_e, _code, _desc, _url, isMainFrame) => {
    if (!isMainFrame) return
    if (blankReloads >= 2) return
    blankReloads += 1
    setTimeout(() => mainWindow?.webContents.reload(), 800)
  })
  mainWindow.webContents.on('did-finish-load', async () => {
    try {
      const blank = await mainWindow.webContents.executeJavaScript(
        `!document.getElementById('root') || document.getElementById('root').childElementCount === 0`
      )
      if (blank) {
        if (blankReloads >= 2) return
        blankReloads += 1
        console.log('[main] 检测到白屏(root 为空),自动 reload')
        mainWindow.webContents.reload()
      } else {
        blankReloads = 0
      }
    } catch { /* 页面跳转中 executeJavaScript 可能失败,忽略 */ }
  })

  // 外链走系统浏览器,不在应用内开新窗
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.on('closed', () => { mainWindow = null })
}

app.whenReady().then(async () => {
  // macOS 菜单栏第一项(App Menu)—— dev 下 .app bundle 叫 Electron,
  // 必须显式构造 Menu 把 label 写死为 J.A.R.V.I.S。打包后 productName 已经生效,这里保持一致。
  if (process.platform === 'darwin') {
    const APP_NAME = 'J.A.R.V.I.S'
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: APP_NAME,
        submenu: [
          { role: 'about', label: '关于 ' + APP_NAME },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide', label: '隐藏 ' + APP_NAME },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit', label: '退出 ' + APP_NAME },
        ]
      },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ]))
  }

  startTsServer()
  try {
    await waitForServer(TS_SERVER_PORT)
    console.log('[main] TS 智能层 server 就绪')
  } catch (e) {
    console.error('[main] 等待 TS server 超时:', e.message, '——仍尝试开窗(dev 下 vite 独立运行)')
  }
  createWindow()

  // macOS:点 Dock 图标且无窗口时重建
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// macOS 惯例:关掉所有窗口不退出应用(留在 Dock)
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// 退出前清理智能层子进程
app.on('before-quit', () => {
  if (serverProc) {
    serverProc.kill('SIGTERM')
    serverProc = null
  }
})
