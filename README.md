# TODO清单 · shixu-todo

一款忠实延续附件原型的本地优先桌面清单应用。冷白画布、三栏工作区、任务列表、日历、今日进度，配合系统托盘与默认 Alt+M 快捷呼出。

## 0.0.2 安装包与 Agent skill

[发布下载页](https://github.com/lumikavon/shixu-todo/releases/tag/0.0.2) 提供 Windows x64 安装器、macOS Apple Silicon / Intel 的 DMG 与 ZIP、Linux x64 的 AppImage 与 DEB，以及独立的 `shixu-socket-0.0.2.zip` 和 `SHA256SUMS`。仓库为私有，需要有访问权限的 GitHub 账号。安装包使用 Electron，当前未进行代码签名或 macOS 公证。

[本地自动化接口与使用说明](docs/AUTOMATION.md) 介绍 Unix socket / Windows 命名管道、第三方工具接入、版本冲突处理和统计口径。Agent skill 解压到技能目录后即可通过 Node.js 调用，不需要安装 npm 依赖。

Windows 安装器和 Linux DEB 还提供独立的 `shixu-todo-cli` 命令，安装后无需额外安装 Node.js。启动 TODO清单后运行 `shixu-todo-cli --help` 查看用法。

## 功能

- 任务新建、编辑、备注、截止日期/时间、三级优先级、完成/恢复、删除与撤销；新建任务默认不设截止日期和时间。任务行提供独立的编辑、删除图标。
- 今日（含逾期）、近期、全部、已完成、按清单和按日期浏览；搜索、筛选、排序与实时计数。
- 清单新建、改名、颜色和安全删除；桌面/窄窗口自适应。
- 固定保留「默认清单」，所有入口新建任务默认归入它，可主动选择其他清单；旧任务归属不变，旧数据在内存中补齐默认清单，首次修改时持久化。
- 首次启动空任务；在设置中主动选择演示数据，明确标注为示例。
- 本机持久化、版本校验、备份导入导出；错误状态不会声称“保存成功”。
- Tauri 桌面：单实例、托盘菜单、关闭驻留、可配置全局快捷键、窗口位置恢复。
- 设置中可开启开机自启动与静默启动；静默启动直接驻留系统托盘，继续接收提醒。托盘不可用时自动显示窗口，可通过托盘、全局快捷键或再次启动唤回。
- 列表、网格和 Monaco 文本视图快速切换并记住选择；通过 `- [ ]` / `- [x]` 和侧边勾选编辑，自动同步并保留备注、日期和任务编号。格式错误暂停同步，支持格式修复。
- 日程起止时间、备注、完成状态与提前提醒；待办可单独设置提醒时间。应用或托盘运行时发送系统通知，重启补发最近 24 小时错过的提醒并去重。
- 日历日期支持右键「添加日程」（键盘可用 Shift+F10）；其他位置不显示浏览器默认右键菜单。日程提醒可单次响铃，设置中可选择系统默认、闹钟或柔和提示，支持试听和关闭声音。
- 可拖动的动态精灵作为 AI 入口，点击从右侧展开聊天抽屉，保留草稿和对话。设置中的 OpenAI Compatible 页面配置服务地址、模型与密钥，保存到 `~/.config/ai.yml`。操作先预览、应用时检查记录版本，支持抽屉内撤销；已保存的密钥只保留在原生后端。
- OpenAI Compatible 标签页提供「API 测试」：使用当前表单值，空密钥沿用已保存值；只发简短测试消息，不发送任务/日程/聊天记录，也不会自动保存。
- 本日 / 本周 / 本月任务完成数、待办数与完成率；本周从周一开始、本月按自然月。保留近 7 天 / 30 天完成趋势、环比与同比，零总量显示 0.0%。
- 本地认证自动化接口：第三方工具和 Agent 可查询、新建、修改、完成/恢复和删除待办及日程。Unix 使用 socket，Windows 使用同协议命名管道；外部更新同步界面，版本校验保护未保存编辑。
- 统一窗口外轮廓；侧栏标题和个人区域固定，中间导航独立滚动；开发模式显示 DevTools 切换按钮，生产模式禁用。
- 核心任务不需要账户，没有遥测。可选的 AI Config Manager 集成用于同步配置；AI 为主动使用的外部服务，聊天时会将当前已保存的清单和日程作为上下文发送给所配置的服务。

七项新增功能的使用方式与本次实机证据见 [功能扩展与验收](docs/FEATURES-20261014.md)。
精灵、聊天抽屉与 OpenAI Compatible 设置的最新变更见 [AI 助手改版记录](docs/AI-COMPANION-20261014.md)。
八项交互修改、测试命令及验证边界见 [2026-10-15 修改与验证记录](docs/CHANGES-20261015.md)。

## 快速开始

Electron 开发与打包需要 Node.js 22.12+（本次使用 Node 24）和 npm。仅在使用保留的 Tauri 开发入口时需要 Rust stable 1.90+ 及目标平台依赖：Windows 为 Microsoft C++ Build Tools 和 WebView2；Linux 为 GTK/WebKitGTK 等开发包；macOS 为 Xcode Command Line Tools。

```sh
npm ci
npm run dev
```

浏览器预览地址为 http://127.0.0.1:1420。浏览器预览使用该来源的 localStorage，不能注册系统托盘或全局快捷键，与桌面文件存储彼此独立。请使用导出/导入迁移数据。清除浏览器数据会删除预览记录。

```sh
npm run desktop:dev
npm run desktop:build
```

桌面开发会自动启动 Vite。生产构建资源完全本地打包，不需要常驻开发服务器。

Electron 入口同样支持上述功能：先 `npm run dev`，再在另一终端 `npm run electron:dev`；生产模式使用 `npm run electron:run`。运行中的 Electron 可能占用其依赖文件，安装或更新依赖前先退出该项目的 Electron 实例。

## 测试与构建

```sh
npm test
npm run build
cd src-tauri
cargo test --locked --no-default-features
cargo check --locked
```

无桌面依赖的 Rust 测试覆盖数据存储和窗口恢复策略；它不启动 Tauri 窗口。完整 `cargo check` 需要目标平台依赖。

Windows Electron 快捷键实机验证：先运行 `npm run build`，再运行 `node tests/verify-shortcuts-electron.mjs`。脚本使用临时用户目录，覆盖 Ctrl+N、Ctrl+I、Monaco 输入焦点、聊天草稿保留和弹窗保护；结果写入 `evidence/shortcuts-electron-results.json`。

Windows Electron 启动设置实机验证：先运行 `npm run build`，再运行 `node tests/verify-startup-electron.mjs`。脚本使用临时用户目录和独立命名的临时系统启动项，验证静默启动、窗口唤回、开关保存、系统注册/移除及跨重启生效；结束后清理临时启动项与目录。

浏览器测试（需本机允许启动 Chromium）：

```sh
npx playwright install chromium
npm run test:e2e
```

九档响应式对比脚本及运行参数见 `tests/capture-comparison.mjs`。实际已运行、未运行与受阻项目记录在 [测试报告](docs/TEST-REPORT.md)。不要把 DOM 测试当成真实浏览器布局测试，也不要把交叉编译当成 Windows 实机验收。

## 使用提示

- Ctrl/⌘ N：新建任务；Ctrl/⌘ I：打开拾序精灵聊天抽屉并聚焦输入框；Ctrl/⌘ K：搜索；Ctrl/⌘ Enter：保存编辑；Esc：关闭弹窗。
- 新快捷键在应用获得焦点时生效，文本编辑器中也可使用；已有编辑、设置或确认弹窗时不打断当前操作。精灵抽屉中按 Ctrl/⌘ N 可新建任务并保留聊天草稿，重复按 Ctrl/⌘ I 不会关闭抽屉。原有单键 N 保留，在非输入状态下按当前视图添加任务或日程。
- Alt+M：桌面默认显示/隐藏窗口；可在设置中修改。系统占用该组合时会显示错误。
- 默认关闭窗口后保留托盘；彻底退出请使用托盘“退出拾序”。托盘初始化失败时避免隐藏至无法恢复的状态。
- 在「设置与备份 → 通用与备份 → 桌面体验」中启用「开机自启动」，保存后下次登录系统自动运行；「静默启动」独立控制下次启动是否显示主窗口，两个开关默认关闭。
- JSON 备份是明文，包含任务与备注，请保存在安全位置。导入会替换当前清单，操作前请阅读确认说明。
- 原生存储路径、文件原子写入、备份恢复和原生限制见 [NATIVE.md](docs/NATIVE.md)。

## 工程结构

```text
src/                 页面逻辑、领域校验、本机适配、原型样式
src-tauri/           Tauri 配置、Rust 桌面宿主与存储
tests/               领域/存储/DOM 测试、Playwright 与对比脚本
evidence/            真实测试日志和受阻说明
design-reference/    未修改的输入原型、PNG 与设计规范
docs/                计划、用户故事、技术说明、安全和验收报告
scripts/             可复现源码打包
```

核心待办与日程不需要服务器或账号；AI 助手需要服务地址、模型和 API Key。`design-reference/` 用于复核，不参与运行。源码包不包含 node_modules、target、用户数据库或构建缓存。

## 视觉与发布边界

界面保留原型 CSS 主体、断点、文案、布局和 SVG，再补充设置/数据管理/确认界面。实际像素级一致性仍须在可启动浏览器与目标系统复核；不同系统字体也会影响像素结果。

预览版本如没有代码签名，不应描述为正式签名发行。安装、托盘、全局快捷键冲突、多屏 DPI、开机启动等系统行为需要目标机器原生验收，参阅 [发布清单](docs/RELEASE-CHECKLIST.md)。依赖版本由两份 lockfile 固定；许可见 LICENSE 和 THIRD-PARTY-NOTICES.md。
