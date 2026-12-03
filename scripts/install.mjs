/**
 * 安装脚本: 将扩展复制到 Pi 用户级全局扩展目录(~/.pi/agent/extensions/).
 * 跨平台(Windows/macOS/Linux), 可重复执行(覆盖升级).
 */

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const sourceFile = join(projectRoot, "pi-codex-reset-tracker.ts");
const targetDir = join(homedir(), ".pi", "agent", "extensions");
const targetFile = join(targetDir, "pi-codex-reset-tracker.ts");

if (!existsSync(sourceFile)) {
  console.error(`未找到扩展源文件: ${sourceFile}`);
  process.exit(1);
}

mkdirSync(targetDir, { recursive: true });
copyFileSync(sourceFile, targetFile);
console.log(`已安装: ${targetFile}`);
console.log("重启 Pi 或在会话中执行 /reload 后生效.");
