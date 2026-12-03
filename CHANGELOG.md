# Changelog

## [1.0.1] - 2026-12-03

- package.json 补充 repository / bugs / homepage 字段, npm 页面关联 GitHub 源码仓库
- README 增加源码仓库链接

## [1.0.0] - 2026-12-03

首个版本。

- 状态栏展示下一次 Codex 额度重置时间(北京时间)与倒计时, 仅 GPT 订阅(官方 Codex)模型下显示
- 状态区分: 已宣布重置 / 重置中(到点未确认) / 重置完成 / 暂无计划 / 数据过期 / 获取失败
- 模糊时间措辞(如 "by EOD")以 "前" 标注截止语义, 不显示为确定时间
- `/codex-reset-tracker` 详情面板: 公告 / 摘要 / 原始 X 链接 / 数据时效, 支持立即刷新与复制链接
- 新公告 `ctx.ui.notify` 提醒, 按公告 id 去重, 多 Pi 实例共享基线
- 多实例共享本地缓存, 5 分钟自动刷新, 网络异常保留旧数据并标记 `!离线` / `!过期`
- 状态 key `usage-tibo-reset`, 紧随 @narumitw/pi-usage 额度显示之后, 不互相覆盖
