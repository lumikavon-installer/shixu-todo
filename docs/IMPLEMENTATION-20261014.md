# 拾序功能扩展实施记录

用户授权范围：统一窗口与页面圆角、开发工具按钮、侧栏固定头尾、Monaco 待办文本编辑、日程与提醒、读取 ~/.config/ai.yml 的 AI Chat、近一周/一月完成统计及同比环比。

## 数据与接口契约

- 主数据升级到 version 2，保持现有本地存储键和文件路径。读取 v1 时在内存中迁移；首次成功保存保留原始备份，未来版本继续阻止覆盖。
- 根对象：version, projects, tasks, sample, schedules（缺省 []）。
- Task 保留现有字段，新增 reminderAt（null 或带时区 RFC3339）。
- Schedule：id, title, start, end（本地 YYYY-MM-DDTHH:mm），notes, reminderMinutes（null 或 0..10080 整数）, done, created。end 必须晚于 start；暂不自动生成重复日程。
- Rust Task 字段 reminder_at；Schedule 字段 reminder_minutes；serde 使用 camelCase。字段严格校验，字节限额不变。
- 文本编辑以 - [ ] / - [x] 行同步，内部跟踪任务 ID，保留备注/日期/优先级等元数据。空行允许；非规范行标记错误并暂停整次同步，提供格式修复。删除仅影响进入编辑器的任务范围。失败/外部更新保留编辑缓冲。
- 文本控制器 createTaskTextView({container, statusElement, onSave, onDirty, onError}) 异步创建；返回 reset(tasks,{projectId,date,revision,scopeId}), refresh(tasks,meta), flush(), isDirty(), setReadOnly(bool), repair(), dispose()。onSave({tasks,scopeIds,baseRevision}) 支持布尔或 {success:true,revision,tasks}；主应用使用完整提交任务确认，scope 改变清空撤销历史。
- completionStats(tasks, now) 返回 week/month，各含 current, previous, yearAgo, delta, percent, yearDelta, yearPercent, series[{date,count}], start, end, encouragement。按当前已完成任务 completedAt 的本地日期统计；7/30 天含今天，环比前一个等长窗口，同比窗口整体移到去年并处理闰日。零基数百分比为 null，不生成 Infinity。
- 两个桌面宿主暴露 ai_get_config, ai_save_config, ai_chat, window_toggle_devtools。配置状态仅返回 path, baseUrl, model, hasApiKey, configured；apiKey 空白保持原值。默认 YAML 路径为用户 home/.config/ai.yml，结构 ai.openai.base_url/api_key/model；保存前备份并保留无关项。
- ai_chat 接收 messages（仅 user/assistant，有界历史）和 context（有界 JSON 字符串），固定由原生读取的配置决定 URL/认证。返回 reply 和 actions；模型只提出操作，前端严格校验、展示预览，用户应用时检查 revision 并走现有 commit/save 队列。
- AI action 枚举：create_task、update_task（id + changes）、delete_task（id）、complete_task（id + done）、create_schedule、update_schedule（id + changes）、delete_schedule、create_project。最多 20 项，禁止未知字段、任意路径、脚本、URL 调用；最终状态再做严格校验。
- 提醒调度运行于桌面后端，在托盘隐藏时继续。未完成任务 reminderAt、未完成日程 start-reminderMinutes 到时触发；原生 ledger 持久化去重，启动补发最近 24 小时错过的提醒。触发 reminder 事件并发送系统通知。明确提示退出应用后不提醒。
- DevTools 仅开发模式返回 runtime.devMode=true 并允许切换；生产模式按钮隐藏且原生命令拒绝。
- UI 与原生边界采用 22 逻辑像素半径，最大化为 0；页面由单一 app 根容器裁剪，内层不叠加不同圆角。

## 验证待办

原有 121 项测试、v1/v2 校验与持久化、文本添加/修改/删除/非法行/重复标题/冲突、提醒去重与重启、AI 配置与动作验证、统计边界、浏览器实际 Monaco 与侧栏滚动、Tauri/Electron 开发与生产窗口。执行结果将在完成后记录，不能把 mock 当作真实 AI/系统通知验收。

源码备份：C:/Users/virtualink/AppData/Local/Temp/shixu-todo-before-features-20261014-092825。
