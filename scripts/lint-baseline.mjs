#!/usr/bin/env node
// lint 基线门禁：跑 Biome，把 error 级诊断按 (文件, 规则) 聚合计数，与 lint/baseline.json 比对。
// 只减不增：基线内且计数不超过基线的豁免；基线外新条目或计数超过基线的，打印明细并退出 1。
// 用法：
//   node scripts/lint-baseline.mjs           按基线比对（基线不存在时首次生成并退出 0）
//   node scripts/lint-baseline.mjs --update  重写 lint/baseline.json
// 依赖：仅 node 内置模块；Biome 由根 node_modules 提供，版本见 baseline 的 biomeVersion 字段。

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_PATH = join(ROOT, "lint", "baseline.json");
const UPDATE = process.argv.includes("--update");

function readBiomeVersion() {
  const require = createRequire(import.meta.url);
  return require(join(ROOT, "node_modules", "@biomejs", "biome", "package.json")).version;
}

// 运行 biome lint --reporter=json。biome 发现诊断时退出码非零，属预期，只要 stdout 是合法 JSON 就算执行成功。
function runBiome() {
  const bin = join(ROOT, "node_modules", ".bin", "biome");
  const result = spawnSync(bin, ["lint", "--reporter=json"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (!result.stdout || !result.stdout.trimStart().startsWith("{")) {
    process.stderr.write("biome lint 未输出合法 JSON：\n");
    process.stderr.write((result.stderr || result.stdout || "(无输出)").slice(0, 4000) + "\n");
    process.exit(1);
  }
  return JSON.parse(result.stdout);
}

// 只聚合 severity=error 且 category 以 lint/ 开头的诊断；定位不到文件的 lint error 直接失败，不静默吞掉。
function aggregateErrors(diagnostics) {
  const counts = new Map();
  for (const d of diagnostics) {
    if (d.severity !== "error" || !String(d.category || "").startsWith("lint/")) continue;
    const file = d.location && d.location.path;
    if (!file) {
      process.stderr.write(`lint error 缺少文件路径，无法进基线，请人工处理：${d.message}\n`);
      process.exit(1);
    }
    const key = `${file}|${d.category}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function entriesFromCounts(counts) {
  return [...counts.entries()]
    .map(([key, count]) => {
      const sep = key.indexOf("|");
      return { file: key.slice(0, sep), rule: key.slice(sep + 1), count };
    })
    .sort((a, b) => (a.file === b.file ? (a.rule < b.rule ? -1 : 1) : a.file < b.file ? -1 : 1));
}

function topRules(entries, n = 3) {
  const byRule = new Map();
  for (const e of entries) byRule.set(e.rule, (byRule.get(e.rule) || 0) + e.count);
  return [...byRule.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([rule, count]) => ({ rule, count }));
}

function buildBaseline(counts) {
  const entries = entriesFromCounts(counts);
  return {
    generatedAt: new Date().toISOString(),
    biomeVersion: readBiomeVersion(),
    entries,
    burndown: topRules(entries),
  };
}

function entriesEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function writeBaseline(baseline) {
  mkdirSync(dirname(BASELINE_PATH), { recursive: true });
  writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
}

// ---- 主流程 ----
const report = runBiome();
const counts = aggregateErrors(report.diagnostics || []);

if (!existsSync(BASELINE_PATH)) {
  writeBaseline(buildBaseline(counts));
  console.log(`首次生成 lint/baseline.json：${counts.size} 个 (file, rule) 条目，共 ${[...counts.values()].reduce((a, b) => a + b, 0)} 条 error 级诊断。`);
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
const baselineMap = new Map(
  (baseline.entries || []).map((e) => [`${e.file}|${e.rule}`, e.count]),
);

const violations = [];
let exempted = 0;
for (const [key, count] of counts) {
  const allowed = baselineMap.get(key);
  if (allowed === undefined) {
    const sep = key.indexOf("|");
    violations.push({ file: key.slice(0, sep), rule: key.slice(sep + 1), count, allowed: 0, kind: "新增" });
  } else if (count > allowed) {
    const sep = key.indexOf("|");
    violations.push({ file: key.slice(0, sep), rule: key.slice(sep + 1), count, allowed, kind: "超基线" });
  } else {
    exempted += 1;
  }
}

console.log(`biome ${readBiomeVersion()}：error 级 (file, rule) 条目 ${counts.size} 个；基线条目 ${baselineMap.size} 个；豁免 ${exempted} 个。`);

if (UPDATE) {
  const next = buildBaseline(counts);
  // 条目无变化时不刷新 generatedAt/biomeVersion，保证 --update 幂等（无 diff）；条目变化才更新时间戳与版本。
  if (entriesEqual(next.entries, baseline.entries || [])) {
    console.log("基线条目无变化，lint/baseline.json 保持原样（无 diff）。");
  } else {
    writeBaseline(next);
    console.log(`lint/baseline.json 已重写：条目 ${baselineMap.size} -> ${counts.size}，generatedAt 已刷新。`);
  }
  if (violations.length > 0) {
    console.log("注意：本次运行存在超基线条目，--update 已把它们写进新基线（只应在随附修复说明时使用）。");
  }
  process.exit(0);
}

if (violations.length > 0) {
  console.error(`发现 ${violations.length} 个基线外 error 条目：`);
  for (const v of violations) {
    console.error(`  [${v.kind}] ${v.file}  规则 ${v.rule}  现有 ${v.count} / 基线 ${v.allowed}`);
  }
  console.error("修复这些诊断，或经评审后用 --update 更新基线（须随分期修复说明）。");
  process.exit(1);
}

console.log("全部 error 级诊断都在基线内，lint 门禁通过。");
