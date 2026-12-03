/**
 * 冒烟脚本: 使用 pi 同款 jiti 加载器加载已安装的扩展文件,
 * 验证 TS 解析与工厂函数注册(不调用 LLM, 不发网络请求).
 */

import { createRequire } from "node:module";
import { join } from "node:path";
import { homedir } from "node:os";

const require = createRequire(import.meta.url);
const piRequire = createRequire(join(homedir(), ".pi", "agent", "npm", "node_modules", "pi-mcp-adapter", "package.json"));
const { createJiti } = piRequire("jiti");

const installedPath = join(homedir(), ".pi", "agent", "extensions", "pi-codex-reset-tracker.ts");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const mod = jiti(installedPath);
const factory = mod.default ?? mod;

if (typeof factory !== "function") {
  console.error("FAIL: 扩展默认导出不是函数");
  process.exit(1);
}

const registered = { events: [], commands: [] };
const mockPi = {
  on(name) {
    registered.events.push(name);
  },
  registerCommand(name) {
    registered.commands.push(name);
  },
};

factory(mockPi);

const expectEvents = ["session_start", "model_select", "session_shutdown"];
const okEvents = expectEvents.every((e) => registered.events.includes(e));
const okCommand = registered.commands.includes("codex-reset-tracker");

console.log(`事件注册: ${registered.events.join(", ")}`);
console.log(`命令注册: ${registered.commands.join(", ")}`);
if (okEvents && okCommand) {
  console.log("SMOKE PASS: jiti 加载成功, 事件与命令注册完整");
} else {
  console.error("FAIL: 注册不完整");
  process.exit(1);
}
