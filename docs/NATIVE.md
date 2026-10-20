# 拾序桌面层

## 实现边界

拾序采用 Tauri 2、Rust 与系统 WebView。`src-tauri/Cargo.lock` 锁定已验证的依赖；当前解析版本包括 Tauri 2.12.3、全局快捷键插件 2.4.1、单实例插件 2.5.3 与原生文件对话框插件 2.8.2。

- 默认 `Alt+M` 显示/隐藏主窗口。设置可更换组合键，要求包含 Alt、Ctrl 或 Command。先注册新组合键，再提交设置并注销旧键；冲突时保留旧键。未注册成功的快捷键不会显示为可用。
- 托盘菜单包含显示、隐藏、记一件事与退出。左键切换窗口；再次启动应用聚焦已有实例。
- 默认关闭到托盘。托盘创建失败时改为最小化到任务栏；Linux 还检查 StatusNotifier 宿主，缺少托盘扩展时不把唯一窗口隐藏。关闭到托盘可在设置取消。
- 退出先发出 `quit-requested`，由前端等待保存队列并处理未提交编辑，然后调用 `quit_app`。反复点击关闭或退出不会强制绕过保存确认。
- 保存窗口大小、位置、最大化状态。位置恢复使用已连接显示器的工作区域；监视器移除、负坐标布局、越界与超大尺寸均有纯逻辑测试。拖动/缩放用单一工作线程去抖，关闭、隐藏和退出时立即保存。
- 设置支持「开机自启动」：登录当前系统用户后自动运行拾序。Windows 使用当前用户启动项，macOS 使用系统登录项（Tauri 使用 LaunchAgent），Linux 使用 XDG autostart。更改系统注册后才提交设置，提交失败会回滚；应用启动和读取设置只查询系统状态，尊重用户在系统设置中关闭的启动项。
- 设置支持「静默启动」：独立于开机自启动，下次启动时保持主窗口隐藏并驻留托盘，提醒与本地自动化接口继续运行；托盘、全局快捷键或再次打开应用可唤回。托盘不可用时显示主窗口。首次唤回前不恢复最大化、不覆盖已保存的窗口位置，避免静默启动时闪出窗口。旧设置缺少这两个字段时均默认关闭；浏览器预览禁用这两个开关。
- 不包含账号、云同步或遥测；业务网络请求仅用于用户主动发送的 AI 聊天。原生提醒通过系统通知与页面提醒投递。WebView2 自身更新由系统与 Microsoft 的配置管理。

## 本地数据与恢复

系统应用数据目录由 Tauri 解析，子目录标识为 `app.shixu.todo`。典型位置由平台规则决定：Windows `%APPDATA%`、macOS `~/Library/Application Support`、Linux `$XDG_DATA_HOME` 或 `~/.local/share` 下的应用专属目录。

固定文件：

| 文件 | 用途 |
| --- | --- |
| `state.json` | 当前项目与任务 |
| `state.backup.json` | 上一次有效状态 |
| `settings.json` | 全局快捷键、关闭方式、启动偏好与提醒声音 |
| `geometry.json` | 窗口恢复数据 |
| `state.corrupt.json` 等隔离文件 | 恢复前保留的原始不可读数据 |

状态完全校验后，以同目录临时文件写入、文件同步、原子替换提交；支持的平台还同步目录。新状态提交失败不会先改变内存中的任务。保存前重新检查磁盘数据，检测到外部修改会阻止覆盖。

主文件损坏且备份有效时尝试自动恢复，并保留原始文件。两份都不可读时禁止普通保存，界面显示恢复说明；只有用户确认导入有效 JSON 后才恢复写入。高于当前版本的数据不会被旧备份自动覆盖。隔离文件已有不同内容时阻止覆盖隔离证据。

应用读取版本 1 和 2，统一保存为版本 2。v1 在内存中迁移，不在启动时改写；首次成功保存另存原始 v1 备份。旧版 v1 缺少 `sample` 时默认 false，缺少 `completedAt` 时默认 null；v2 增加日程与任务提醒。未知未来版本的主文件或备份阻止普通保存与导入，不被归为损坏数据隔离。不猜测无版本或 v0 文件的含义。未知字段、重复 ID、缺失项目引用、无效日期/时间、非法枚举、超出范围的数值及大文件均拒绝。

校验边界：1–100 个项目、最多 10,000 个任务、JSON 最多 5 MiB、ID 最多 128 个 UTF-16 单元、项目名称最多 24、标题最多 120、备注最多 2,000。时间必须关联真实日期；完成时间须为严格 RFC3339；任务创建时间为非负 JavaScript 安全整数。具体跨端接受/拒绝案例见 `tests/fixtures/validator-parity.json`。

## IPC 合约

所有命令仅服务本地主窗口，不暴露 shell、任意文件读写或任意路径参数。

| 命令 | 参数 | 结果 |
| --- | --- | --- |
| `load_state` | 无 | `{state, settings, runtime}` |
| `save_state` | `{state}` | 校验后保存；失败抛出中文错误 |
| `update_settings` | `{settings}` | 实际保存的 settings |
| `import_state` | `{json}` | 已校验并持久化的 AppState |
| `export_state` | 无 | JSON 文本；全新空清单可导出但不触发初始写入 |
| `import_from_file` | 无 | 原生选择器读取 UTF-8 JSON，取消返回 null；不自行导入 |
| `export_to_file` | 无 | 原生保存选择器后原子导出，返回 `{path}`；取消返回 null |
| `show_main` / `hide_main` | 无 | 显示或安全隐藏/最小化 |
| `window_minimize` | 无 | 最小化主窗口（融合标题栏按钮） |
| `window_toggle_maximize` | 无 | 最大化/还原切换（融合标题栏按钮与双击） |
| `window_close` | 无 | 关闭按钮：收进托盘或走保存确认退出，与设置一致 |
| `window_is_maximized` | 无 | 当前是否最大化（融合按钮图标与圆角切换） |
| `quit_app` | 无 | 前端完成保存确认后退出 |
| `ai_get_config` | 无 | 脱敏配置状态，包含 hasApiKey，不返回密钥 |
| `ai_save_config` | `{baseUrl,model,apiKey}` | 备份并更新 ~/.config/ai.yml，空密钥保留原值 |
| `ai_chat` | `{messages,context}` | `{reply,actions}`，仅返回建议，不直接改写任务 |
| `window_toggle_devtools` | 无 | 开发模式切换工具并返回打开状态；生产模式拒绝 |

`runtime` 包含 `trayAvailable`、`shortcutRegistered`、`startAtLoginAvailable`、`storageWritable` 和 `warnings`。运行中错误通过 `native-warning` 发出。托盘新建发出 `new-task`，退出请求发出 `quit-requested`。原生导出路径由操作系统对话框返回，网页不能指定路径。

runtime 还包含 devMode。提醒事件 reminder 共同包含 id/title/kind；时间字段在 Tauri 为 at、Electron 为 dueAt。调度读取成功提交的状态，隐藏到托盘仍继续；仅补发最近 24 小时错过的提醒。去重记录先落盘后投递，因此重启不会重复相同提醒；落盘后、投递前崩溃可能漏发。Tauri 使用 reminders-ledger.json，Electron 使用 reminders.ledger.json，两宿主的应用数据目录独立。

待办提醒使用带时区 RFC3339，日程起止采用本地 YYYY-MM-DDTHH:mm。不存在的夏令时时段拒绝保存；重复时段选择最早对应时刻。应用完全退出时不发送提醒。

CSP 限制脚本与资源来源，生产版本无远程加载；功能权限仅开放事件监听/取消监听。桌面文件选择、快捷键与窗口操作由 Rust 控制，没有向前端开放泛用插件权限。

## 构建与验证

环境要求：Node.js 22.12+（或 20.19+）、Rust 1.90+（建议当前稳定版）、各平台的 [Tauri 前置依赖](https://v2.tauri.app/start/prerequisites/)。Windows 正式构建建议 MSVC 工具链和 WebView2；Linux 需要 GTK 3、WebKitGTK 4.1、Ayatana AppIndicator 等开发包。macOS 需要 13.3+（系统 WebView 支持 Safari 16.4 的 oklch/color-mix）与 Xcode Command Line Tools；未在 macOS 实机验证。

```sh
npm ci
npm run build
npm run tauri dev
npm run tauri build
cargo test --manifest-path src-tauri/Cargo.toml --no-default-features --lib
```

无需 GTK 即可运行纯 Rust 存储/恢复/几何测试。完整桌面编译与真实 GUI 验收是独立步骤；纯逻辑测试和 Windows 交叉编译不能替代设备验收。

本次环境的 Windows GNU 交叉构建使用 Rust `x86_64-pc-windows-gnu` 目标与 MinGW。构建时 `windres` 需要可执行的 `x86_64-w64-mingw32-gcc` 预处理器；环境只有 `gcc-posix` 时可在临时工具目录添加同名链接，不需要改动项目代码或其他项目。

早期结果保留在 docs/TEST-REPORT.md / docs/RELEASE-CHECKLIST.md。本次 Windows 实机扩展与测试结果见 FEATURES-20261014.md，包括 Tauri 新窗口、AI Chat、Electron 开发/生产接口及系统通知投递。macOS/Linux、多屏热拔插、安装器、代码签名等仍未由本次运行证明。

## 官方参考

- [全局快捷键](https://v2.tauri.app/plugin/global-shortcut/)
- [系统托盘](https://v2.tauri.app/learn/system-tray/)
- [单实例](https://v2.tauri.app/plugin/single-instance/)
- [原生对话框](https://v2.tauri.app/plugin/dialog/)
- [Tauri 安全与权限](https://v2.tauri.app/security/)
