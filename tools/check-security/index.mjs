#!/usr/bin/env node
// check:security — проверки безопасности для вехи В5 (AGENTS.md § 5, § 6):
//   1. Поиск секретов в отслеживаемых файлах git + опциональный gitleaks.
//   2. Статические правила (XSS sinks, eval, sql.raw, чистота ядер) + опциональный semgrep.
//   3. Проверка зависимостей продакшена: npm audit --omit=dev --audit-level=high.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const errors = [];

function hasBinary(name) {
  const res = spawnSync("which", [name], { stdio: "ignore" });
  return res.status === 0;
}

function trackedFiles() {
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  return out.split("\0").filter(Boolean);
}

/** Удаляет строчные и блочные комментарии JS/TS, не трогая строковые и regex-литералы. */
function stripComments(source) {
  const REGEX_KEYWORDS = new Set([
    "return",
    "throw",
    "case",
    "in",
    "of",
    "typeof",
    "void",
    "delete",
    "await",
    "yield",
    "new",
    "else",
    "do",
  ]);
  let out = "";
  let i = 0;
  let canStartRegex = true;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < source.length) {
        const c = source[i];
        out += c;
        if (c === "\\") {
          i++;
          if (i < source.length) out += source[i];
        } else if (c === quote) {
          i++;
          break;
        }
        i++;
      }
      canStartRegex = false;
    } else if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
    } else if (ch === "/" && canStartRegex) {
      // Regex-литерал: не путаем с делением и комментарием внутри `/.../`.
      out += ch;
      i++;
      let inClass = false;
      while (i < source.length) {
        const c = source[i];
        out += c;
        if (c === "\\") {
          i++;
          if (i < source.length) out += source[i];
        } else if (c === "[") {
          inClass = true;
        } else if (c === "]") {
          inClass = false;
        } else if (c === "/" && !inClass) {
          i++;
          break;
        } else if (c === "\n") {
          i++;
          break;
        }
        i++;
      }
      canStartRegex = false;
    } else if (/[A-Za-z_$]/.test(ch)) {
      let word = "";
      while (i < source.length && /[A-Za-z0-9_$]/.test(source[i])) {
        word += source[i];
        i++;
      }
      out += word;
      canStartRegex = REGEX_KEYWORDS.has(word);
    } else if (/[0-9]/.test(ch)) {
      while (i < source.length && /[0-9._eExXbBoOa-fA-Fn]/.test(source[i])) {
        out += source[i];
        i++;
      }
      canStartRegex = false;
    } else if (/\s/.test(ch)) {
      out += ch;
      i++;
    } else {
      out += ch;
      canStartRegex = !")]}".includes(ch);
      i++;
    }
  }
  return out;
}

// 1. Встроенный поиск секретов (дополняет gitleaks).
const SECRET_PATTERNS = [
  { name: "private key header", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: "OpenAI/API key", re: /\bsk-[A-Za-z0-9_-]{32,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
];

const files = trackedFiles();
let secretFilesChecked = 0;
for (const rel of files) {
  if (/(^|\/)\.env($|\.)/.test(rel) && !rel.endsWith(".env.example")) {
    errors.push(`secret: в git отслеживается .env-файл: ${rel}`);
    continue;
  }
  if (!/\.(ts|tsx|js|mjs|cjs|json|yml|yaml|md|env|example|sql|sh)$/.test(rel)) continue;
  if (rel.endsWith("package-lock.json")) continue;
  const full = path.join(root, rel);
  if (!existsSync(full)) continue;
  const content = readFileSync(full, "utf8");
  secretFilesChecked++;
  for (const { name, re } of SECRET_PATTERNS) {
    if (re.test(content)) {
      errors.push(`secret: подозрение на ${name} в ${rel}`);
    }
  }
}

// 2. Встроенные статические правила (XSS sinks, dynamic eval, raw SQL, чистота ядер).
const CODE_RULES = [
  {
    name: "dangerouslySetInnerHTML",
    re: /\bdangerouslySetInnerHTML\b/,
    scope: /^apps\/web\/src\//,
  },
  {
    name: "innerHTML / outerHTML",
    re: /\b(?:innerHTML|outerHTML)\s*=/,
    scope: /^(apps|packages)\/[^/]+\/src\//,
  },
  { name: "document.write", re: /\bdocument\.write\s*\(/, scope: /^(apps|packages)\/[^/]+\/src\// },
  { name: "eval()", re: /\beval\s*\(/, scope: /^(apps|packages)\/[^/]+\/src\// },
  { name: "new Function()", re: /\bnew\s+Function\s*\(/, scope: /^(apps|packages)\/[^/]+\/src\// },
  { name: "sql.raw()", re: /\bsql\.raw\s*\(/, scope: /^apps\/server\/src\// },
  {
    name: "Date.now() in pure core",
    re: /\bDate\.now\s*\(/,
    scope: /^packages\/(crdt|server-core|client-core|sim)\/src\/(?!cli\.ts$)/,
  },
  {
    name: "Math.random() in pure core",
    re: /\bMath\.random\s*\(/,
    scope: /^packages\/(crdt|server-core|client-core|sim)\/src\/(?!cli\.ts$)/,
  },
  {
    name: "child_process in pure core",
    re: /node:child_process|["']child_process["']/,
    scope: /^packages\/(crdt|server-core|client-core|sim)\/src\/(?!cli\.ts$)/,
  },
];

let codeFilesChecked = 0;
for (const rel of files) {
  if (!/\.(ts|tsx|js|mjs)$/.test(rel)) continue;
  const matching = CODE_RULES.filter((rule) => rule.scope.test(rel));
  if (matching.length === 0) continue;
  const full = path.join(root, rel);
  if (!existsSync(full)) continue;
  const content = stripComments(readFileSync(full, "utf8"));
  codeFilesChecked++;
  for (const rule of matching) {
    if (rule.re.test(content)) {
      errors.push(`sast: ${rule.name} в ${rel}`);
    }
  }
}

// 3. Опциональные внешние сканеры: gitleaks и semgrep (в CI обязательны при REQUIRE_EXTERNAL_SECURITY=1).
const requireExternal =
  process.argv.includes("--require-external") || process.env.REQUIRE_EXTERNAL_SECURITY === "1";
const externalStatus = [];
if (hasBinary("gitleaks")) {
  const res = spawnSync("gitleaks", ["detect", "--no-banner", "--source", "."], {
    cwd: root,
    stdio: "inherit",
  });
  externalStatus.push(`gitleaks=${res.status === 0 ? "ok" : "fail"}`);
  if (res.status !== 0) errors.push("gitleaks обнаружил потенциальные секреты");
} else {
  externalStatus.push("gitleaks=skipped(not installed)");
  if (requireExternal) errors.push("gitleaks не установлен (требуется в CI)");
}

if (hasBinary("semgrep")) {
  const res = spawnSync(
    "semgrep",
    ["--config", "p/typescript", "--config", "p/javascript", "--error", "apps", "packages"],
    {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, SEMGREP_SEND_METRICS: "off" },
    },
  );
  externalStatus.push(`semgrep=${res.status === 0 ? "ok" : "fail"}`);
  if (res.status !== 0) errors.push("semgrep обнаружил проблемы безопасности");
} else {
  externalStatus.push("semgrep=skipped(not installed)");
  if (requireExternal) errors.push("semgrep не установлен (требуется в CI)");
}

// 4. npm audit (продакшн-зависимости, уровень high+).
const auditRes = spawnSync("npm", ["audit", "--omit=dev", "--audit-level=high"], {
  cwd: root,
  encoding: "utf8",
});
if (auditRes.status !== 0) {
  console.error(auditRes.stdout);
  console.error(auditRes.stderr);
  errors.push("npm audit --omit=dev --audit-level=high завершился с ошибкой");
}

console.log(
  `check:security: secrets=${secretFilesChecked} files, sast=${codeFilesChecked} files, ${externalStatus.join(", ")}, audit=${auditRes.status === 0 ? "ok" : "fail"}`,
);
if (errors.length > 0) {
  for (const error of errors) console.error(`  ✗ ${error}`);
  process.exit(1);
}
