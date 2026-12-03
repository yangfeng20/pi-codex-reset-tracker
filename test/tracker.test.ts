/**
 * pi-codex-reset-tracker 测试
 *
 * 覆盖: 北京时间格式化 / 倒计时 / 截止语义判定 / GPT 订阅模型判定 /
 * 状态机推导(已宣布/重置中/已完成/暂无计划/过期/离线/拉取失败) /
 * 完成信号保守判定 / 通知去重 / 共享缓存读写与去请求 /
 * 扩展集成(mock ExtensionAPI: 启动拉取/多实例/模型切换/命令面板/失败降级).
 */

import { test } from "node:test";
import { strictEqual as eq, ok, match } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import extension, {
  buildDisplay,
  currentAnnouncementId,
  detectNewAnnouncement,
  findCompletionTs,
  formatBeijing,
  formatCountdown,
  isDeadlineWording,
  isOfficialCodexModel,
  readCache,
  shouldFetch,
  writeCache,
  STATUS_KEY,
  type Announcement,
  type StatusPayload,
} from "../pi-codex-reset-tracker.ts";

const CODEX_MODEL = {
  provider: "openai-codex",
  api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
};

const EVENT_TEXT_VAGUE = 'Source excerpt: "Tomorrow, we reset again. Will just say that it will by EOD."';
const EVENT_TEXT_PRECISE = "We will reset usage at 4pm PT today.";

function makeEvent(overrides: Partial<Announcement> = {}): Announcement {
  return {
    id: "EVT-1",
    announcedAt: "2026-12-02T04:44:12.000Z",
    sourceUrl: "https://x.com/thsottiaux/status/1",
    title: { zh: "Codex 用量重置记录", en: "A Codex usage reset was reported" },
    summary: { zh: "明天再次重置", en: EVENT_TEXT_VAGUE },
    ...overrides,
  };
}

function makePayload(overrides: Partial<StatusPayload> = {}): StatusPayload {
  return {
    latest_update: makeEvent(),
    scheduled: { event: makeEvent(), scheduledFor: "2026-12-03T08:00:00.000Z" },
    meta: { checked_at: "2026-12-03T06:30:20.703Z", fresh: true },
    ...overrides,
  };
}

/* ==================== 单元测试 ==================== */

test("formatBeijing 使用固定 UTC+8, 不随系统时区变化", () => {
  eq(formatBeijing(Date.parse("2026-12-03T08:00:00Z")), "12/03 16:00");
  eq(formatBeijing(Date.parse("2026-12-03T00:00:00Z")), "12/03 08:00");
  eq(formatBeijing(Date.parse("2026-01-01T16:30:00Z")), "01/02 00:30");
});

test("formatCountdown 紧凑格式与边界", () => {
  eq(formatCountdown(0), "<1m");
  eq(formatCountdown(59_999), "<1m");
  eq(formatCountdown(60_000), "1m");
  eq(formatCountdown(3_600_000), "1h");
  eq(formatCountdown(3_660_000), "1h1m");
  eq(formatCountdown(5_400_000), "1h30m");
  eq(formatCountdown(86_400_000), "1d");
  eq(formatCountdown(90_000_000), "1d1h");
  eq(formatCountdown(-5), "<1m");
});

test("isDeadlineWording: 模糊措辞与默认按截止语义, 精确时间才不加「前」", () => {
  eq(isDeadlineWording(EVENT_TEXT_VAGUE), true);
  eq(isDeadlineWording("Resets will be pushed by EOD"), true);
  eq(isDeadlineWording("not a specific time to give flexibility"), true);
  eq(isDeadlineWording("Tomorrow we reset again"), true);
  eq(isDeadlineWording(EVENT_TEXT_PRECISE), false);
  eq(isDeadlineWording("the reset lands at 16:00 UTC"), false);
});

test("isOfficialCodexModel 判定口径与 pi-usage 一致", () => {
  eq(isOfficialCodexModel(CODEX_MODEL), true);
  eq(isOfficialCodexModel({ ...CODEX_MODEL, api: ["openai-codex-responses"] }), true);
  eq(isOfficialCodexModel({ ...CODEX_MODEL, provider: "anthropic" }), false);
  eq(isOfficialCodexModel({ ...CODEX_MODEL, api: "openai-completions" }), false);
  eq(isOfficialCodexModel({ ...CODEX_MODEL, baseUrl: "https://api.openai.com/v1" }), false);
  eq(isOfficialCodexModel({ ...CODEX_MODEL, baseUrl: "not-a-url" }), false);
  eq(isOfficialCodexModel(null), false);
  eq(isOfficialCodexModel(undefined), false);
});

test("buildDisplay: 已宣布重置显示时间与倒计时", () => {
  const now = Date.parse("2026-12-03T04:30:00Z");
  const display = buildDisplay(makePayload(), now);
  eq(display.kind, "scheduled");
  eq(display.text, "Tibo ↻ 12/03 16:00 前 (3h30m)");
});

test("buildDisplay: 公告含精确时间时不加「前」", () => {
  const now = Date.parse("2026-12-03T04:30:00Z");
  const payload = makePayload({
    scheduled: {
      event: makeEvent({ summary: { en: EVENT_TEXT_PRECISE } }),
      scheduledFor: "2026-12-03T08:00:00.000Z",
    },
    latest_update: makeEvent({ summary: { en: EVENT_TEXT_PRECISE } }),
  });
  const display = buildDisplay(payload, now);
  eq(display.text, "Tibo ↻ 12/03 16:00 (3h30m)");
});

test("buildDisplay: 到点且无完成信号显示重置中(保守)", () => {
  const now = Date.parse("2026-12-03T09:00:00Z");
  const display = buildDisplay(makePayload({ meta: { checked_at: "2026-12-03T08:55:00.000Z", fresh: true } }), now);
  eq(display.kind, "in_progress");
  eq(display.text, "Tibo ↻ 12/03 16:00 重置中");
});

test("buildDisplay: 到点且有严格晚于计划公告的完成信号显示已重置", () => {
  const now = Date.parse("2026-12-03T09:00:00Z");
  const payload = makePayload({
    meta: { checked_at: "2026-12-03T08:55:00.000Z", fresh: true },
    latest_update: makeEvent({
      id: "EVT-2",
      announcedAt: "2026-12-03T08:40:00.000Z",
      summary: { zh: "重置已全部推送", en: "Resets all propagated." },
    }),
  });
  const display = buildDisplay(payload, now);
  eq(display.kind, "completed");
  eq(display.text, "Tibo ✓ 12/03 16:00 已重置");
});

test("buildDisplay: 无计划时仅 48 小时内确认的重置显示已重置", () => {
  const recent = makePayload({
    scheduled: null,
    latest_update: makeEvent({
      id: "EVT-2",
      announcedAt: "2026-12-03T08:40:00.000Z",
      summary: { en: "Resets all propagated." },
    }),
  });
  eq(buildDisplay(recent, Date.parse("2026-12-03T09:00:00Z")).kind, "completed");

  const old = makePayload({
    scheduled: null,
    latest_update: makeEvent({
      id: "EVT-2",
      announcedAt: "2026-11-20T08:40:00.000Z",
      summary: { en: "Resets all propagated." },
    }),
  });
  eq(buildDisplay(old, Date.parse("2026-12-03T09:00:00Z")).kind, "no_plan");
});

test("buildDisplay: 暂无计划", () => {
  const display = buildDisplay(
    makePayload({ scheduled: null, meta: { checked_at: "2026-12-03T08:55:00.000Z", fresh: true } }),
    Date.parse("2026-12-03T09:00:00Z"),
  );
  eq(display.kind, "no_plan");
  eq(display.text, "Tibo: 暂无重置计划");
});

test("buildDisplay: 拉取失败且无缓存", () => {
  const display = buildDisplay(null, Date.now());
  eq(display.kind, "fetch_failed");
  eq(display.text, "Tibo: 获取失败");
});

test("buildDisplay: 数据过期标记", () => {
  const payload = makePayload({
    scheduled: null,
    meta: { checked_at: "2026-12-03T06:30:20.703Z", fresh: false },
  });
  const display = buildDisplay(payload, Date.parse("2026-12-03T09:00:00Z"));
  ok(display.text.endsWith(" !过期"), display.text);
});

test("buildDisplay: 离线标记(沿用旧数据)", () => {
  const now = Date.parse("2026-12-03T04:30:00Z");
  const display = buildDisplay(makePayload(), now, { offline: true });
  eq(display.text, "Tibo ↻ 12/03 16:00 前 (3h30m) !离线");
});

test("findCompletionTs: 计划公告自身的 all done 历史描述不算本次完成", () => {
  const payload = makePayload();
  eq(findCompletionTs(payload, payload.scheduled!.event), undefined);
});

test("findCompletionTs: 早于计划公告的确认记录不算本次完成", () => {
  const payload = makePayload({
    latest_confirmed_reset: makeEvent({
      id: "OLD-1",
      announcedAt: "2026-09-26T18:17:54.000Z",
      summary: { en: "Resets all propagated." },
    }),
    latest_broad_reset: makeEvent({
      id: "OLD-1",
      announcedAt: "2026-09-26T18:17:54.000Z",
      summary: { en: "Resets all propagated." },
    }),
    latest_update: makeEvent(),
  });
  eq(findCompletionTs(payload, payload.scheduled!.event), undefined);
});

test("findCompletionTs: 严格晚于计划公告且含完成措辞才认定", () => {
  const payload = makePayload({
    latest_update: makeEvent({
      id: "EVT-2",
      announcedAt: "2026-12-03T08:40:00.000Z",
      summary: { en: "Resets all propagated." },
    }),
  });
  eq(findCompletionTs(payload, payload.scheduled!.event), Date.parse("2026-12-03T08:40:00.000Z"));
});

test("detectNewAnnouncement: 首次静默建基线, 仅 id 变化时提醒", () => {
  eq(detectNewAnnouncement(makePayload(), null), null);
  eq(detectNewAnnouncement(makePayload(), "EVT-1"), null);
  const changed = makePayload({
    latest_update: makeEvent({ id: "EVT-9", announcedAt: "2026-12-03T02:00:00.000Z" }),
  });
  eq(detectNewAnnouncement(changed, "EVT-1"), "EVT-9");
  eq(currentAnnouncementId(makePayload()), "EVT-1");
  eq(currentAnnouncementId(makePayload({ latest_update: undefined, scheduled: null })), null);
});

test("共享缓存: 原子写读回环, 损坏文件容忍为 null", () => {
  const dir = mkdtempSync(join(tmpdir(), "pcrt-"));
  try {
    const cachePath = join(dir, "cache.json");
    const cache = { fetchedAt: 123, payload: makePayload(), lastNotifiedId: "EVT-1" };
    writeCache(cachePath, cache);
    eq(readCache(cachePath)?.fetchedAt, 123);
    eq(readCache(cachePath)?.lastNotifiedId, "EVT-1");
    writeFileSync(cachePath, "{broken json", "utf8");
    eq(readCache(cachePath), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shouldFetch: 缓存新鲜时多实例不重复请求", () => {
  const now = 1_000_000;
  eq(shouldFetch(null, now, 300_000), true);
  eq(shouldFetch({ fetchedAt: now - 1000, payload: null, lastNotifiedId: null }, now, 300_000), false);
  eq(shouldFetch({ fetchedAt: now - 300_000, payload: null, lastNotifiedId: null }, now, 300_000), true);
  eq(shouldFetch({ fetchedAt: undefined as unknown as number, payload: null, lastNotifiedId: null }, now, 300_000), true);
});

/* ==================== 扩展集成测试(模拟 ExtensionAPI) ==================== */

interface MockCtx {
  model: unknown;
  ui: {
    setStatus: (key: string, value: string | undefined) => void;
    notify: (msg: string, level?: string) => void;
    select: (title: string, items: string[]) => Promise<string | undefined>;
  };
}

function createMockPi() {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
  const commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<void> }> = {};
  return {
    pi: {
      on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
        (handlers[name] ??= []).push(fn);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        commands[name] = def;
      },
    } as never,
    handlers,
    commands,
  };
}

function createMockCtx(model: unknown, selectSequence: string[] = []) {
  const statuses: Array<[string, string | undefined]> = [];
  const notifications: string[] = [];
  let selectIndex = 0;
  const ctx: MockCtx = {
    model,
    ui: {
      setStatus(key, value) {
        statuses.push([key, value]);
      },
      notify(msg) {
        notifications.push(msg);
      },
      async select() {
        return selectSequence[selectIndex++] ?? "[关闭]";
      },
    },
  };
  return { ctx, statuses, notifications };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stubFetch(payloads: StatusPayload[]) {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    const payload = payloads[Math.min(calls, payloads.length - 1)];
    calls += 1;
    return { ok: true, status: 200, json: async () => payload } as Response;
  }) as typeof fetch;
  return {
    get calls() {
      return calls;
    },
    restore() {
      globalThis.fetch = original;
    },
  };
}

function stubFetchFailure() {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("network down");
  }) as typeof fetch;
  return {
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** 生成相对当前时间的计划, 倒计时稳定落在 3h30m */
function payloadIn30m30s(): StatusPayload {
  const scheduledFor = new Date(Date.now() + 3 * 3_600_000 + 30 * 60_000 + 30_000).toISOString();
  const event = makeEvent({ announcedAt: new Date().toISOString() });
  return {
    latest_update: event,
    scheduled: { event, scheduledFor },
    meta: { checked_at: new Date().toISOString(), fresh: true },
  };
}

function withTempCache(fn: (cachePath: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pcrt-int-"));
  const cachePath = join(dir, "cache.json");
  const previous = process.env.PI_CODEX_RESET_TRACKER_CACHE;
  process.env.PI_CODEX_RESET_TRACKER_CACHE = cachePath;
  return fn(cachePath).finally(() => {
    if (previous === undefined) delete process.env.PI_CODEX_RESET_TRACKER_CACHE;
    else process.env.PI_CODEX_RESET_TRACKER_CACHE = previous;
    rmSync(dir, { recursive: true, force: true });
  });
}

test("集成: 启动即拉取并渲染状态栏, 首次不通知", async () => {
  await withTempCache(async () => {
    const fetchStub = stubFetch([payloadIn30m30s()]);
    try {
      const mock = createMockPi();
      extension(mock.pi);
      const { ctx, statuses, notifications } = createMockCtx(CODEX_MODEL);
      await mock.handlers["session_start"][0](undefined, ctx);
      await delay(50);
      const last = statuses.at(-1);
      eq(last?.[0], STATUS_KEY);
      match(last?.[1] ?? "", /^Tibo ↻ \d{2}\/\d{2} \d{2}:\d{2} 前 \(3h30m\)$/);
      eq(notifications.length, 0);
      eq(fetchStub.calls, 1);
      await mock.handlers["session_shutdown"][0](undefined, ctx);
    } finally {
      fetchStub.restore();
    }
  });
});

test("集成: 非 GPT 订阅模型不显示, 切回后恢复", async () => {
  await withTempCache(async () => {
    const fetchStub = stubFetch([payloadIn30m30s()]);
    try {
      const mock = createMockPi();
      extension(mock.pi);
      const { ctx, statuses } = createMockCtx({ provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" });
      await mock.handlers["session_start"][0](undefined, ctx);
      await delay(50);
      eq(statuses.at(-1)?.[0], STATUS_KEY);
      eq(statuses.at(-1)?.[1], undefined, "非 GPT 订阅模型应清除状态栏");

      ctx.model = CODEX_MODEL;
      await mock.handlers["model_select"][0]({ model: CODEX_MODEL }, ctx);
      match(statuses.at(-1)?.[1] ?? "", /^Tibo ↻ \d{2}\/\d{2} \d{2}:\d{2} 前 \(3h30m\)$/, "切回 GPT 订阅模型应恢复状态栏");
      await mock.handlers["session_shutdown"][0](undefined, ctx);
    } finally {
      fetchStub.restore();
    }
  });
});

test("集成: 多实例共享缓存不重复请求, 新公告只通知一次", async () => {
  await withTempCache(async (cachePath) => {
    const first = payloadIn30m30s();
    const second = payloadIn30m30s();
    second.latest_update = makeEvent({ id: "EVT-NEW", announcedAt: new Date().toISOString() });
    second.scheduled = { event: second.latest_update, scheduledFor: second.scheduled?.scheduledFor };
    const fetchStub = stubFetch([first, second]);
    try {
      const mockA = createMockPi();
      extension(mockA.pi);
      const a = createMockCtx(CODEX_MODEL);
      await mockA.handlers["session_start"][0](undefined, a.ctx);
      await delay(50);

      const mockB = createMockPi();
      extension(mockB.pi);
      const b = createMockCtx(CODEX_MODEL);
      await mockB.handlers["session_start"][0](undefined, b.ctx);
      await delay(50);
      eq(fetchStub.calls, 1, "实例 B 应命中共享缓存, 不再发请求");
      eq(b.statuses.at(-1)?.[0], STATUS_KEY);

      const mockC = createMockPi();
      extension(mockC.pi);
      const c = createMockCtx(CODEX_MODEL, ["[立即刷新]", "[关闭]"]);
      await mockC.handlers["session_start"][0](undefined, c.ctx);
      await delay(50);
      await mockC.commands["codex-reset-tracker"].handler("", c.ctx);
      eq(fetchStub.calls, 2, "命令中立即刷新应强制拉取");
      ok(c.notifications.some((msg) => msg.includes("Tibo 新公告")), "新公告应触发一次通知");
      eq(readCache(cachePath)?.lastNotifiedId, "EVT-NEW", "通知基线应更新");

      const mockD = createMockPi();
      extension(mockD.pi);
      const d = createMockCtx(CODEX_MODEL, ["[立即刷新]", "[关闭]"]);
      await mockD.handlers["session_start"][0](undefined, d.ctx);
      await delay(50);
      await mockD.commands["codex-reset-tracker"].handler("", d.ctx);
      eq(d.notifications.filter((msg) => msg.includes("Tibo 新公告")).length, 0, "同一公告不重复通知");

      for (const mock of [mockA, mockB, mockC, mockD]) {
        await mock.handlers["session_shutdown"][0](undefined, a.ctx);
      }
    } finally {
      fetchStub.restore();
    }
  });
});

test("集成: 拉取失败保留旧数据并标记离线", async () => {
  await withTempCache(async (cachePath) => {
    const payload = payloadIn30m30s();
    writeCache(cachePath, { fetchedAt: Date.now() - 10 * 60_000, payload, lastNotifiedId: currentAnnouncementId(payload) });
    const failStub = stubFetchFailure();
    try {
      const mock = createMockPi();
      extension(mock.pi);
      const { ctx, statuses } = createMockCtx(CODEX_MODEL);
      await mock.handlers["session_start"][0](undefined, ctx);
      await delay(50);
      const last = statuses.at(-1);
      eq(last?.[0], STATUS_KEY);
      match(last?.[1] ?? "", /^Tibo ↻ \d{2}\/\d{2} \d{2}:\d{2} 前 \(3h30m\) !离线$/);
      await mock.handlers["session_shutdown"][0](undefined, ctx);
    } finally {
      failStub.restore();
    }
  });
});

test("集成: 拉取失败且无缓存显示获取失败", async () => {
  await withTempCache(async () => {
    const failStub = stubFetchFailure();
    try {
      const mock = createMockPi();
      extension(mock.pi);
      const { ctx, statuses } = createMockCtx(CODEX_MODEL);
      await mock.handlers["session_start"][0](undefined, ctx);
      await delay(50);
      eq(statuses.at(-1)?.[1], "Tibo: 获取失败");
      await mock.handlers["session_shutdown"][0](undefined, ctx);
    } finally {
      failStub.restore();
    }
  });
});
