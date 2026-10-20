# 拾序 · 视觉规范

采用 Modern minimal：冷白画布、细线分区、克制的蓝色强调，以及面向桌面操作的三栏布局。

```css
:root {
  --bg:      oklch(99% 0.002 240);
  --surface: oklch(100% 0 0);
  --fg:      oklch(18% 0.012 250);
  --muted:   oklch(54% 0.012 250);
  --border:  oklch(92% 0.005 250);
  --accent:  oklch(58% 0.18 255);
  --font-display: -apple-system, BlinkMacSystemFont, 'SF Pro Display', system-ui, sans-serif;
  --font-body:    -apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, sans-serif;
  --font-mono: 'SFMono-Regular', Consolas, monospace;
}
```

- 密集工具界面使用统一系统字体，标题字距 -0.02em，数字使用等宽数字。
- 主区域留白，任务以列表呈现；只有弹窗与浮层使用阴影。
- 蓝色用于主操作、选中状态和进度；红色只表示逾期或高优先级。
- 导航、任务、日历各司其职；窄窗口收起日历，小屏使用抽屉导航。
- 示例任务明确标注；所有计数和进度均从当前任务计算。

本项目是原创 TODO 应用设计，未提供待复刻网站，因此不执行网站镜像、素材抓取或原站保真评分。
