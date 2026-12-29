# pi-codex-reset-tracker

> 源码仓库: https://github.com/yangfeng20/pi-codex-reset-tracker

Pi 全局扩展: 自动追踪 Tibo(OpenAI Codex 负责人)在 X 上宣布的 Codex 全局额度重置计划,
在 Pi 底部同时展示最近动态和下次计划, 时间统一为北京时间.

用 [LimitDigest RSS](https://limitdigest.com/resets/feed.xml) 的 Codex 普通重置分类识别事件,
从 [NextReset](https://nextreset.net/developers/) 补充原帖、确认记录和计划,
并读取 [WillCodexReset](https://willcodexreset.com/) 的公开预告和普通重置观测卡片. 按 Tibo 原帖 ID 合并,
不需要密钥、LLM 或额外 npm 依赖.

## 状态栏效果

```
Tibo ↻ 上次 12/28 08:00 已触发 | 下次 待公布
Tibo ✓ 上次公告 12/12 12:09 已重置 | 下次 12/14 16:00 前 (3h32m)
Tibo ↻ 动态 12/28 08:04 待核实 | 下次 已预告, 时间待定
Tibo ↻ 上次 未知 | 下次 12/03 16:00 已到点, 待确认
Tibo: 获取失败
```

- "已触发" 表示已分类的记录给出了明确触发时刻, 不代表个人账号已到账. 只有发帖时间时标为公告时间. 完成状态需要确认记录或明确的完成表述.
- 更新的公告暂时无法分类时显示 "待核实", 历史依据留在详情面板. 不把储备重置当作普通重置.
- 第三方观测时间显示为 "左右", 不等同于官方确认. 仅说 today 或 tomorrow 时不把窗口结束时间当成计划时间.
- 有结构化计划时间才倒计时, 截止时间加 "前". 到点未确认最多保留 2 小时. 没有时间的普通预告最多提示 48 小时. 不按历史均值预测.
- 第三方来源可能延迟或漏收. "待公布" 表示当前没有可用的预告, 不排除临时重置.
- 仅在当前模型为 GPT 订阅(官方 Codex)模型时显示并定时轮询, 非 Codex 模型不空跑请求, 判定口径与
  [@narumitw/pi-usage](https://www.npmjs.com/package/@narumitw/pi-usage) 的
  `isOfficialCodexModel` 一致。
- Pi footer 按状态 key 字母序拼接各扩展状态, 本扩展 key 为 `usage-tibo-reset`,
  因此始终紧随 pi-usage 的 `usage` 额度显示之后展示, 不覆盖其状态栏。

## 命令

在 Pi 中执行 `/codex-reset-tracker` 打开详情面板 (TUI 模式下为分区卡片式只读信息区 + 底部交互操作区, 光标不会落到展示文案上):

- **信息展示区**: 状态总览 / 计划时间 / 公告发布时间与完整自动折行摘要 / 重置节奏统计 (上次/均隔/总次) / 近期动态 / 数据采集时间与时效
- `[r] 立即刷新`: 原位强制拉取最新数据并展示成功或失败反馈
- `[x] 打开 Tibo 原帖 (X)`: 在系统默认浏览器打开原始 X 推文链接
- `[w] 打开 nextreset.net`: 在系统默认浏览器直接打开 `https://nextreset.net/zh/#codex` 官网
- `[c] 复制 X 链接`: 复制原帖链接到剪贴板(Windows/macOS/Linux)
- `[q] 关闭面板`: 支持 `↑↓` / `j` / `k` 选择、`Enter` 执行、鼠标左键点击及 `Esc` 退出

## 通知

检测到新的重置公告时通过 `ctx.ui.notify()` 提醒一次, 按公告 id 去重:
首次运行静默建立基线, 同一公告不重复通知, 多 Pi 实例共享通知基线。

## 多实例共享缓存

缓存文件默认位于 `~/.pi/agent/pi-codex-reset-tracker-cache.json`
(可用环境变量 `PI_CODEX_RESET_TRACKER_CACHE` 覆盖), 多个 Pi 实例共享:

- 启动即取数据, 之后每 5 分钟自动刷新(满足 API 端 1 次/分钟的轮询下限)。
- 缓存新鲜(5 分钟内)时其他实例直接复用, 不重复请求。
- 缓存采用临时文件 + 原子改名写入, 并发安全; 文件损坏自动容忍(视为无缓存)。
- 保留最近 64 条重置证据. 仅一个来源可用时标记 `!单源`, 全部不可用时沿用缓存并标记 `!离线`, 数据过期显示 `!过期`.

## 安装

### 通过 pi 安装(推荐)

```bash
pi install npm:pi-codex-reset-tracker
```

也可在 [Pi 包画廊](https://pi.dev/packages) 中搜索 `pi-codex-reset-tracker` 安装。

### 手动安装

```bash
node scripts/install.mjs
```

或手动复制 `pi-codex-reset-tracker.ts` 到 `~/.pi/agent/extensions/`。
安装后重启 Pi 或在会话中执行 `/reload` 生效。

## 测试

```bash
npm test
```

覆盖: 北京时间格式化 / 倒计时 / 截止语义判定 / GPT 订阅模型判定 / 状态机推导 /
完成信号保守判定 / 通知去重 / 共享缓存 / mock ExtensionAPI 集成(启动拉取、多实例、
模型切换、命令面板、失败降级)。

## 隐私

- 自动或手动刷新时并行 GET `https://willcodexreset.com/`, `https://limitdigest.com/resets/feed.xml` 和 `https://nextreset.net/api/status`.
- 不读取或外发个人账户用量. 缓存包含公开公告、归并后的历史、采集状态和通知基线.

## License

MIT
