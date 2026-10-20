# 拾序测试报告

测试日期：2026-10-13（UTC）。固定场景时间：2026-10-13 10:00:00 UTC。

## 结论

- **118 项可执行前端检查通过，0 失败，0 跳过。**
- 17 项 Playwright 真浏览器测试已编写，测试发现/配置校验通过；**尚未执行**。
- 全部 9 个指定视口的应用截图、参考 HTML 运行截图、横向溢出及像素对比均 **未执行**。不能据此宣称视觉完全一致或桌面端已完成实机验收。
- 实际检查了提供的 `todo-desktop-preview.png`（2160×1500）和原始 HTML。原始 CSS 前缀、主要元素 ID、布局尺寸声明及响应式断点均通过静态保留检查；这不是浏览器渲染证明。

## 已通过的检查

### 模型、导入与持久化：85 项

- 原始 v1 的 12 个任务、3 个清单及备注、日期、完成记录兼容。
- 首次运行使用空任务；示例需明确载入。
- 日期、闰年、时间与日期配对、标题/清单/备注长度、最大数据量及 5 MiB 限制。
- 错误版本、缺失版本、未知字段、重复任务/清单 ID、空白/控制字符 ID、无效引用、优先级和颜色均拒绝。
- UTF-16 emoji 长度边界、JavaScript 安全整数边界、严格 RFC3339 完成时间。
- 36 份共享结构化校验案例；12 份原始 JSON 案例，包括重复键、Unicode 转义等价键、字符串内引号/括号/反斜杠。
- 损坏记录只读保护、原始字节保留、确认恢复、备份失败不替换现有记录、写入失败、跨窗口版本冲突、偏好与重新载入。

### 真实前端模块的 DOM 交互：28 项

使用 esbuild 打包实际 `src/main.js`，在 jsdom 中执行，并以固定日期和原始示例结构测试：

- 原始场景数量、中文日期、25% 进度、日历标记。
- 新建、编辑标题/备注/日期/时间/清单/优先级；完成、恢复、删除、撤销。
- 空标题、无日期但有时间的表单校验；中文与多行备注。
- 标题、备注、清单及已完成任务搜索；空结果；HTML 样式文本安全显示。
- 高优先级筛选、已完成折叠区、日历筛选与翻月、4 种排序的实际顺序。
- 清单新建、改名、改色、同名拒绝、删除确认、任务移交、撤销；最后一个清单不可删。
- 导出内容可恢复；无效导入、取消导入、确认导入和上一份备份恢复。
- 初次空安装导出；损坏启动、精确原始记录导出、导入恢复；配额失败保留原数据与未提交表单。
- 5 次重复打开/关闭、放弃修改确认与取消、键盘新建/搜索/保存/标签导航。
- 新运行实例读取已保存修改；另一窗口更新阻止陈旧编辑覆盖；损坏外部更新后的有效恢复。
- 移动导航的 inert/展开状态、关闭与程序性焦点恢复、紧凑日历。
- **模拟原生协议**验证保存中冻结输入、退出等待保存、原生警告展示、设置失败后仍可放弃并退出、设置保存成功但状态重查失败、设置保存中冻结。

### 设计源文件检查：5 项

原始 CSS 按原样保留于扩展样式之前；原始 ID、主要布局/断点/减弱动画声明、文案与 9 组视口尺寸完整。

## 浏览器与视觉测试阻塞

标准 Playwright `chromium.launch({ headless: true, executablePath: '/usr/bin/chromium' })` 启动失败。Chromium 报告：

`chrome/browser/process_singleton_posix.cc:297 socket() failed: Operation not permitted (AF_UNIX)`

未尝试绕过限制。记录在 `evidence/browser-blocker.txt`。没有生成替代截图或把 DOM 模拟当作真实页面截图。

| 视口 | 应用/参考截图 | 溢出/像素对比 |
|---|---|---|
| 360×800 | 未执行 | 未执行 |
| 390×844 | 未执行 | 未执行 |
| 430×932 | 未执行 | 未执行 |
| 600×960 | 未执行 | 未执行 |
| 820×1180 | 未执行 | 未执行 |
| 1024×768 | 未执行 | 未执行 |
| 1366×768 | 未执行 | 未执行 |
| 1440×900 | 未执行 | 未执行 |
| 1920×1080 | 未执行 | 未执行 |

机器可读尺寸、截图状态、参考图校验值见 `evidence/screenshot-manifest.json`。

## 验证边界

jsdom 不执行真实 CSS 布局或绘制。测试补充了 dialog、文件读取、下载及 CSS.escape API；原生命令/事件测试使用明确的协议替身。以下仍需支持浏览器或桌面操作系统的环境验证：

- 实际像素、字体、滚动、溢出、颜色、断点和弹窗尺寸。
- 浏览器原生模态焦点约束、真实键盘 Escape 行为、真实下载 UI。
- Tauri 原生窗口、系统托盘、全局快捷键、窗口位置恢复、关闭/退出、安装与卸载。
- 真实 Windows/macOS/Linux 启动以及 WebView 差异。

## 原生后端检查（独立于上述 118 项）

- `cargo test --no-default-features`：**26/26 通过**，0 失败。包括本地原子保存、上一份备份、损坏/缺失主记录恢复、未知版本保护、外部写入冲突、符号链接拒绝、设置/窗口几何，以及 36 份结构化与 12 份原始 JSON 的全部 48 份跨运行时校验案例。
- 纯 Rust `clippy -D warnings` 与 `cargo fmt --check` 通过。
- Windows GNU 目标的桌面代码检查与 `clippy -D warnings` 通过。跨平台编译检查不证明可在 Windows 正常启动。
- Linux 完整 GUI 构建被环境缺少 `glib-2.0.pc` 阻塞；原生 GUI、托盘、全局快捷键、系统对话框、安装器均未运行。
- 最终 Windows Release 链接和文件哈希由交付清单记录；不计入实机验收。

原生证据：`evidence/native/rust-tests.log`、`clippy-core.log`、`clippy-windows.log`、`rustfmt.log`、`linux-prerequisite-blocker.log`。以上结果均不代替实机验证。

## 重跑

```sh
npm ci
npm test

# 支持 Chromium 的机器：先安装官方 Playwright 浏览器，再执行真正的 E2E
npx playwright install chromium
npm run test:e2e

# 原始 HTML 与应用在相同浏览器/日期/视口下截图；需另一个终端运行 npm run dev
node tests/capture-comparison.mjs
```

可通过 `CHROMIUM_PATH` 指定已安装的支持路径，通过 `SHIXU_BASE_URL` 指定应用地址。截图脚本会更新尺寸与区域几何数据；人工视觉检查完成前仍不得宣称像素一致。

## 证据

- `evidence/all-tests.tap`：118 项总结果。
- `evidence/model-storage.tap`：85 项模型与持久化结果。
- `evidence/product-dom.tap`：28 项 DOM/协议模拟结果。
- `evidence/design-contract.tap`：5 项源文件设计保留结果。
- `evidence/playwright-list.txt`：17 项可发现的浏览器用例；仅列表，不是执行结果。
- `evidence/frontend-source-sha256.txt`：被测前端源文件的校验值。
- `tests/fixtures/validator-parity.json` 和 `validator-raw-parity.json`：跨浏览器/原生共享校验输入。
