# pi-codex-reset-tracker

> 源码仓库: https://github.com/yangfeng20/pi-codex-reset-tracker

Pi 全局扩展: 自动追踪 Tibo(OpenAI Codex 负责人)在 X 上宣布的 Codex 全局额度重置计划,
在 Pi 底部状态栏展示下一次重置时间(北京时间)与倒计时。

数据来源为 [nextreset.net](https://nextreset.net/developers/) 公开免费 JSON API, 无需密钥,
全程不调用 LLM, 零额外 npm 依赖。

## 状态栏效果

```
Tibo ↻ 12/03 16:00 前 (3h32m)     已宣布重置(倒计时每分钟本地刷新)
Tibo ↻ 12/03 16:00 重置中          已到点但官方未确认完成(保守, 不谎报完成)
Tibo ✓ 12/03 16:00 已重置          检测到完成信号
Tibo: 暂无重置计划                 无计划
Tibo ↻ 12/03 16:00 前 (3h32m) !过期   数据超时未更新(标记时效性)
Tibo ↻ 12/03 16:00 前 (3h32m) !离线   网络异常, 沿用最近一次有效数据
Tibo: 获取失败                     拉取失败且无任何缓存
```

- 时间统一北京时间(固定 UTC+8, 不随系统时区变化)。
- 公告只说 "by EOD" 等模糊时间时以 "前" 标注截止语义; 仅当原文给出精确时间才显示为确定时间。
- 仅在当前模型为 GPT 订阅(官方 Codex)模型时显示, 判定口径与
  [@narumitw/pi-usage](https://www.npmjs.com/package/@narumitw/pi-usage) 的
  `isOfficialCodexModel` 一致。
- Pi footer 按状态 key 字母序拼接各扩展状态, 本扩展 key 为 `usage-tibo-reset`,
  因此始终紧随 pi-usage 的 `usage` 额度显示之后展示, 不覆盖其状态栏。

## 命令

在 Pi 中执行 `/codex-reset-tracker` 打开详情面板:

- 状态 / 计划 / 公告 / 摘要 / 原始 X 链接 / 数据采集时间与时效
- `[立即刷新]` 强制拉取最新数据
- `[复制 X 链接]` 复制原帖链接到剪贴板(Windows/macOS/Linux)
- `[关闭]` 退出面板

## 通知

检测到新的重置公告时通过 `ctx.ui.notify()` 提醒一次, 按公告 id 去重:
首次运行静默建立基线, 同一公告不重复通知, 多 Pi 实例共享通知基线。

## 多实例共享缓存

缓存文件默认位于 `~/.pi/agent/pi-codex-reset-tracker-cache.json`
(可用环境变量 `PI_CODEX_RESET_TRACKER_CACHE` 覆盖), 多个 Pi 实例共享:

- 启动即取数据, 之后每 5 分钟自动刷新(满足 API 端 1 次/分钟的轮询下限)。
- 缓存新鲜(5 分钟内)时其他实例直接复用, 不重复请求。
- 缓存采用临时文件 + 原子改名写入, 并发安全; 文件损坏自动容忍(视为无缓存)。
- 网络异常时保留最近一次有效数据并在状态栏标记 `!离线`。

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

- 唯一的外部请求是每 5 分钟一次对公开 API `https://nextreset.net/api/status` 的 GET。
- 不采集、不外发任何本地数据; 缓存文件仅存 API 响应与通知基线。

## License

MIT
