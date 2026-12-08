/**
 * itch.io Butler 自动推包脚本（CI 独立模块）
 *
 * 将构建产出的干净扩展安装包推送至 itch.io 指定频道（默认 smileyxy/markflow:chromium）。
 * 依赖环境变量：
 * - ITCHIO_API_KEY
 * - ITCHIO_TARGET（默认 smileyxy/markflow:chromium）
 * - ZIP_PATH / RELEASE_TAG / ZIP_NAME
 */

"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");

const BUTLER_DOWNLOAD_URL = "https://broth.itch.zone/butler/linux-amd64/LATEST/archive/default";
const SAFE_TARGET_RE = /^[a-z0-9_-]+\/[a-z0-9_-]+:[a-z0-9._-]+$/i;

function resolveExecutable(cmdName) {
  const probeCmd = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(probeCmd, [cmdName], { encoding: "utf8" });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.trim().split(/\r?\n/)[0];
    if (first) return first.trim();
  }
  return "";
}

function ensureButlerBinary() {
  if (process.env.BUTLER_BIN && fs.existsSync(process.env.BUTLER_BIN)) {
    return process.env.BUTLER_BIN;
  }

  const fromPath = resolveExecutable("butler");
  if (fromPath) return fromPath;

  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error(
      `Unsupported host for automatic butler bootstrap (${process.platform}/${process.arch}); install butler or set BUTLER_BIN.`
    );
  }

  const installDir = path.join(os.tmpdir(), "markflow-butler");
  const zipFile = path.join(installDir, "butler.zip");
  const butlerBin = path.join(installDir, "butler");

  if (!fs.existsSync(butlerBin)) {
    fs.mkdirSync(installDir, { recursive: true });
    console.log("Downloading itch.io butler CLI for linux-amd64...");
    const dl = spawnSync("curl", ["-fsSL", "-L", BUTLER_DOWNLOAD_URL, "-o", zipFile], {
      encoding: "utf8"
    });
    if (dl.status !== 0) {
      throw new Error(`Failed to download butler CLI: ${dl.stderr || dl.stdout || dl.status}`);
    }

    const ex = spawnSync("unzip", ["-oq", zipFile, "-d", installDir], { encoding: "utf8" });
    if (ex.status !== 0 || !fs.existsSync(butlerBin)) {
      throw new Error(`Failed to extract butler CLI: ${ex.stderr || ex.stdout || ex.status}`);
    }
    fs.chmodSync(butlerBin, 0o755);
  }

  return butlerBin;
}

async function main() {
  const {
    ITCHIO_API_KEY: apiKeyRaw,
    ITCHIO_TARGET: targetRaw,
    REQUIRE_PUBLISH: requirePublishRaw,
    ZIP_PATH: zipPath,
    RELEASE_TAG: releaseTag,
    ZIP_NAME: zipName,
    GITHUB_OUTPUT: ghOutput,
    GITHUB_STEP_SUMMARY: ghSummary
  } = process.env;

  const apiKey = String(apiKeyRaw || "").trim();
  const target = String(targetRaw || "smileyxy/markflow:chromium").trim();
  const requirePublish = String(requirePublishRaw || "").toLowerCase() === "true";

  const missingSecrets = [["ITCHIO_API_KEY", apiKey]]
    .filter(([, val]) => !val)
    .map(([name]) => name);

  if (missingSecrets.length > 0) {
    const missingList = missingSecrets.join(", ");
    if (requirePublish) {
      console.error(
        `::error::itch.io publish failed — missing required GitHub Secrets: ${missingList}`
      );
      if (ghSummary) {
        fs.appendFileSync(
          ghSummary,
          [
            "### ❌ itch.io 自动推包失败（缺少必要 Secrets）",
            `- 缺失 Secret：\`${missingList}\``,
            "- 本次由 `workflow_dispatch` 显式启用了 itch.io 发布，请在仓库 Settings → Secrets and variables → Actions 补齐后重试。"
          ].join("\n") + "\n"
        );
      }
      process.exit(1);
    }

    console.warn(`::warning::itch.io auto-publish skipped — missing GitHub Secrets: ${missingList}`);
    if (ghOutput) fs.appendFileSync(ghOutput, "status=skipped\n");
    if (ghSummary) {
      fs.appendFileSync(
        ghSummary,
        [
          "### ⚠️ itch.io 自动同步已跳过",
          `未检测到完整的 itch.io API Secret（缺失：\`${missingList}\`）。`,
          `GitHub Release（\`${zipName}\`）已正常发布；配置好 Secrets 后可随时手动重新运行本工作流自动同步至 itch.io。`
        ].join("\n") + "\n"
      );
    }
    return;
  }

  console.log(`::add-mask::${apiKey}`);

  if (!SAFE_TARGET_RE.test(target)) {
    throw new Error(`Invalid ITCHIO_TARGET format: "${target}"`);
  }
  if (!zipPath || !fs.existsSync(zipPath)) {
    throw new Error(`Extension zip package not found: ${zipPath}`);
  }

  const userVersion = String(releaseTag || "").trim().replace(/^v/i, "");
  if (!userVersion) {
    throw new Error(`Cannot derive userversion from RELEASE_TAG="${releaseTag}"`);
  }

  const butlerBin = ensureButlerBinary();
  const childEnv = Object.assign({}, process.env, { BUTLER_API_KEY: apiKey });

  const verRes = spawnSync(butlerBin, ["-V"], { env: childEnv, encoding: "utf8" });
  if (verRes.status !== 0) {
    throw new Error(`butler -V failed: ${verRes.stderr || verRes.stdout || verRes.status}`);
  }
  console.log(`Butler version: ${(verRes.stdout || verRes.stderr || "").trim()}`);

  const pushArgs = ["push", zipPath, target, "--userversion", userVersion];
  const pushRes = spawnSync(butlerBin, pushArgs, {
    env: childEnv,
    stdio: "inherit"
  });
  if (pushRes.status !== 0) {
    throw new Error(`butler push exited with code ${pushRes.status}`);
  }

  console.log(
    `[itch.io Butler] status=Succeeded target=${target} userversion=${userVersion} file=${zipName || path.basename(zipPath)}`
  );

  if (ghOutput) fs.appendFileSync(ghOutput, "status=published\n");
  if (ghSummary) {
    fs.appendFileSync(
      ghSummary,
      [
        "### ✅ itch.io 自动同步成功",
        `- 目标频道：\`${target}\``,
        `- 版本号：\`${userVersion}\``,
        `- 发布状态：\`Succeeded\``
      ].join("\n") + "\n"
    );
  }
}

main().catch(err => {
  console.error("Unexpected itch.io publish error:", err && err.message ? err.message : String(err));
  process.exit(1);
});
