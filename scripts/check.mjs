// Qwickpos repo checks — dependency-free, run via `npm test` (and in CI).
//
// Guards the invariants that have actually broken before:
//   * JS syntax (node --check on every root module + service worker)
//   * Service-worker precache covers the core shell; lazy routes resolve
//   * Supabase URL + anon key defined ONLY in uganda-pos-core.js
//     (sandbox.html used to duplicate them and drift)
//   * No duplicate edge-function copies at the repo root
//     (uganda-pos-fn-*.ts drifted from supabase/functions/ once already)
//   * No standalone wildcard CORS in edge functions
//   * Migration filenames are timestamped + unique; seed.sql present
//   * Security headers present in _headers; JSON files parse
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

// vm.SourceTextModule needs --experimental-vm-modules. NOTE: plain
// `node --check file.js` is NOT enough — for .js files it parses with
// the CommonJS goal and silently passes ESM early errors like duplicate
// import declarations (this let a broken app.js ship). Re-exec with the
// flag so every file is parsed with the real module goal.
if (!process.execArgv.includes("--experimental-vm-modules")) {
  const r = spawnSync(
    process.execPath,
    ["--experimental-vm-modules", fileURLToPath(import.meta.url)],
    { encoding: "utf8", cwd: path.dirname(fileURLToPath(import.meta.url)) },
  );
  process.stdout.write(r.stdout || "");
  // Forward stderr minus the ExperimentalWarning banner.
  const err = (r.stderr || "")
    .split("\n")
    .filter((l) => !/ExperimentalWarning|trace-warnings/.test(l))
    .join("\n");
  if (err.trim()) process.stderr.write(err + "\n");
  process.exit(r.status ?? 1);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const ok = (cond, label, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures.push(label);
};
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const rootFiles = (re) => fs.readdirSync(ROOT).filter((f) => re.test(f));

// 1. JS syntax — parsed with the ESM goal (catches duplicate declarations,
// unbalanced template literals, etc. that `node --check` on .js misses)
const jsFiles = rootFiles(/^uganda-pos-[\w-]+\.js$/).sort();
let syntaxFailures = [];
for (const f of jsFiles) {
  try {
    new vm.SourceTextModule(fs.readFileSync(path.join(ROOT, f), "utf8"));
  } catch (e) {
    syntaxFailures.push(`${f}: ${String(e.message).split("\n")[0]}`);
  }
}
// sandbox.html inline module gets the same treatment
try {
  const sandboxModule = read("sandbox.html").match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
  if (sandboxModule) new vm.SourceTextModule(sandboxModule);
} catch (e) {
  syntaxFailures.push(`sandbox.html: ${String(e.message).split("\n")[0]}`);
}
ok(syntaxFailures.length === 0, `JS module syntax (${jsFiles.length} files + sandbox)`, syntaxFailures.join("; "));

// 1b. Import/export linking — every named import must resolve to a real
// export of its target module. Browsers hard-fail at LINK time on a
// missing export (syntax parsing alone can't see it — this shipped once
// as endAllUserSessions/getActiveSessions/receiptHtml phantom imports).
// Static approximation: follows `export {...} from "..."` re-exports.
const parseExportList = (body) =>
  body.split(",").map((s) => s.trim()).filter(Boolean).map((part) => {
    const m = part.match(/^(\w+)(?:\s+as\s+(\w+))?$/);
    return m ? { imported: m[1], exported: m[2] || m[1] } : null;
  }).filter(Boolean);
function exportsOf(file, seen = new Set()) {
  // `seen` is a DFS stack (add before recursing, delete after): a global
  // visited-set would make only the FIRST re-export line per target
  // module resolve (core re-exports 5 names from view-pos on 5 lines).
  if (seen.has(file)) return new Set();
  seen.add(file);
  const code = fs.readFileSync(path.join(ROOT, file), "utf8");
  const names = new Set();
  for (const m of code.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/export\s+(?:const|let|var|class)\s+(\w+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/export\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)) {
    const targetExports = exportsOf(path.basename(m[2]), seen);
    for (const e of parseExportList(m[1])) if (targetExports.has(e.imported)) names.add(e.exported);
  }
  for (const m of code.matchAll(/export\s*\{([^}]+)\}(?!\s*from)/g)) {
    for (const e of parseExportList(m[1])) names.add(e.exported);
  }
  if (/export\s+default\b/.test(code)) names.add("default");
  seen.delete(file);
  return names;
}
const linkFailures = [];
function checkImportsIn(code, label) {
  const check = (names, fromPath) => {
    if (fromPath.startsWith("http")) return;
    const target = path.basename(fromPath);
    if (!exists(target)) {
      linkFailures.push(`${label} -> missing file ${fromPath}`);
      return;
    }
    const exps = exportsOf(target);
    for (const n of names) if (!exps.has(n)) linkFailures.push(`${label} imports '${n}' from ${target}`);
  };
  for (const m of code.matchAll(/import\s+(?:(\w+)\s*,?\s*)?\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)) {
    const names = parseExportList(m[2]).map((e) => e.imported);
    if (m[1]) names.push("default");
    check(names, m[3]);
  }
  for (const m of code.matchAll(/(?:const|let|var)\s*\{([^}]+)\}\s*=\s*await\s+import\(["']([^"']+)["']\)/g)) {
    check(m[1].split(",").map((s) => s.trim().split(":")[0].split("=")[0].trim()).filter(Boolean), m[2]);
  }
}
for (const f of jsFiles) checkImportsIn(read(f), f);
try {
  const sb = read("sandbox.html").match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
  if (sb) checkImportsIn(sb, "sandbox.html");
} catch { /* sandbox read errors surface in section 1 */ }
ok(linkFailures.length === 0, "All named imports resolve to real exports", linkFailures.join("; "));

// 2. Service worker precache: core shell only (route views are lazy-loaded
//    and runtime-cached on first visit — see app.js ROUTES + SW header).
const sw = read("uganda-pos-sw.js");
const shellEntries = [...sw.matchAll(/"\.\/([^"]+)"/g)].map((m) => m[1]);
const missingOnDisk = shellEntries.filter((e) => e !== "" && !exists(e));
ok(missingOnDisk.length === 0, "SW precache entries exist on disk", missingOnDisk.join(", "));
const SW_REQUIRED = [
  "index.html", "app.html", "uganda-pos-styles.css", "uganda-pos-core.js",
  "uganda-pos-app.js", "uganda-pos-i18n.js", "uganda-pos-view-signup.js",
  "uganda-pos-view-onboarding.js", "uganda-pos-view-dashboard.js",
  "uganda-pos-view-pos.js", "uganda-pos-manifest.json", "uganda-pos-icon.svg",
];
const notPrecached = SW_REQUIRED.filter((f) => !shellEntries.includes(f));
ok(notPrecached.length === 0, "SW precaches core shell (lazy views cache on first visit)", notPrecached.join(", "));

// 2b. Lazy route loaders resolve: lazyRoute(path, fn) targets exist and
//     export the named render function (the link check in 1b only sees
//     static imports; dynamic paths need this explicit check).
const lazyProblems = [];
{
  const appSrc = read("uganda-pos-app.js");
  for (const m of appSrc.matchAll(/lazyRoute\(\s*["']([^"']+)["']\s*,\s*["'](\w+)["']\)/g)) {
    const target = path.basename(m[1]);
    if (!exists(target)) {
      lazyProblems.push(`lazyRoute target missing: ${m[1]}`);
      continue;
    }
    if (!exportsOf(target).has(m[2])) lazyProblems.push(`${target} does not export ${m[2]}`);
  }
  for (const m of appSrc.matchAll(/import\(\s*["'](\.\/[^"']+)["']\)/g)) {
    if (!exists(path.basename(m[1]))) lazyProblems.push(`dynamic import missing: ${m[1]}`);
  }
}
ok(lazyProblems.length === 0, "Lazy route imports resolve (path + export)", lazyProblems.join("; "));

// 3. Single Supabase config source
const configFiles = [...rootFiles(/\.(js|html)$/), "sandbox.html"].filter((f, i, a) => a.indexOf(f) === i);
const urlRe = /https:\/\/[a-z0-9]+\.supabase\.co/;
const jwtRe = /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6/;
const urlHolders = configFiles.filter((f) => urlRe.test(read(f)));
const jwtHolders = configFiles.filter((f) => jwtRe.test(read(f)));
ok(
  urlHolders.length === 1 && urlHolders[0] === "uganda-pos-core.js",
  "Supabase URL only in uganda-pos-core.js",
  urlHolders.join(", "),
);
ok(
  jwtHolders.length === 1 && jwtHolders[0] === "uganda-pos-core.js",
  "Anon key only in uganda-pos-core.js",
  jwtHolders.join(", "),
);

// 4. No duplicate edge-function sources at repo root
const rootFnCopies = rootFiles(/^uganda-pos-fn-.*\.ts$/);
ok(
  rootFnCopies.length === 0,
  "No uganda-pos-fn-*.ts duplicates at root (supabase/functions/ is canonical)",
  rootFnCopies.join(", "),
);

// 5. No standalone wildcard CORS in edge functions
const fnDir = path.join(ROOT, "supabase", "functions");
const wildcard = fs.existsSync(fnDir)
  ? fs.readdirSync(fnDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(d.name, "index.ts"))
      .filter((rel) => exists(path.join("supabase", "functions", rel)))
      .filter((rel) => /"Access-Control-Allow-Origin":\s*"\*"/.test(read(path.join("supabase", "functions", rel))))
  : [];
ok(wildcard.length === 0, "No wildcard-only CORS in edge functions", wildcard.join(", "));

// 6. Migrations well-formed
const migDir = path.join(ROOT, "supabase", "migrations");
const migrations = fs.existsSync(migDir)
  ? fs.readdirSync(migDir).filter((f) => f.endsWith(".sql"))
  : [];
const badNames = migrations.filter((f) => !/^\d{14}_.+\.sql$/.test(f));
const versions = migrations.map((f) => f.slice(0, 14));
const dupVersions = versions.filter((v, i) => versions.indexOf(v) !== i);
ok(migrations.length >= 30, `Migrations present (${migrations.length})`);
ok(badNames.length === 0, "Migration filenames timestamped", badNames.join(", "));
ok(dupVersions.length === 0, "Migration versions unique", [...new Set(dupVersions)].join(", "));
ok(exists("supabase/seed.sql"), "supabase/seed.sql present");

// 7. Security headers + JSON validity
const headers = exists("_headers") ? read("_headers") : "";
ok(/Content-Security-Policy:/.test(headers), "_headers has Content-Security-Policy");
ok(/X-Content-Type-Options:\s*nosniff/.test(headers), "_headers has X-Content-Type-Options: nosniff");
for (const jf of ["uganda-pos-manifest.json", "package.json"]) {
  let valid = true;
  try { JSON.parse(read(jf)); } catch { valid = false; }
  ok(valid, `${jf} parses`);
}

// 8. No tenant-wide RLS policy anti-pattern in NEW migrations:
//    `business_id in (select id from businesses)` matches EVERY tenant
//    (shipped in v8c for stock_movements; superseded by v19's policy).
//    Historical migration files are frozen, so only v19+ files are scanned.
//    Comment lines ignored.
const rlsOffenders = [];
if (fs.existsSync(migDir)) {
  for (const f of migrations.filter((x) => x >= "20260102080000")) {
    const lines = read(path.join("supabase", "migrations", f)).split("\n");
    lines.forEach((ln, i) => {
      if (ln.trim().startsWith("--")) return;
      if (/select id from businesses\s*\)/.test(ln)) rlsOffenders.push(`${f}:${i + 1}`);
    });
  }
}
ok(rlsOffenders.length === 0, "No tenant-wide RLS anti-pattern in migrations", rlsOffenders.join(", "));

// 9. Vercel deployment config (primary host): cleanUrls + same CSP as
//    the Netlify _headers fallback (Vercel ignores _headers entirely).
let vercelOk = false;
let vercelDetail = "";
try {
  const vercel = JSON.parse(read("vercel.json"));
  const flat = vercel.headers?.flatMap((h) => h.headers || []) || [];
  const cspHere = headers.match(/Content-Security-Policy:\s*(.+)/)?.[1]?.trim();
  const vercelCsp = flat.find((h) => h.key === "Content-Security-Policy")?.value;
  // Cache policy parity too: max-age=0+must-revalidate (ETag revalidation,
  // cheap on prepaid data) — never `no-store` (forces full re-downloads).
  const ccHere = headers.match(/Cache-Control:\s*(.+)/)?.[1]?.trim();
  const vercelCc = flat.find((h) => h.key === "Cache-Control")?.value;
  vercelOk =
    vercel.cleanUrls === true &&
    !!cspHere &&
    vercelCsp === cspHere &&
    vercelCc === ccHere &&
    !/no-store/.test(vercelCc || "");
  if (!vercelOk) vercelDetail = `cleanUrls=${vercel.cleanUrls}, cspMatch=${vercelCsp === cspHere}, cacheMatch=${vercelCc === ccHere} (${vercelCc})`;
} catch (e) {
  vercelDetail = String(e.message).split("\n")[0];
}
ok(vercelOk, "vercel.json: cleanUrls + CSP/cache in sync with _headers", vercelDetail);

// 10/11. Client↔DB contract checks (phantom columns/args have broken
//        this app repeatedly: sales_returns.efris_credit_note,
//        businesses.primary_phone, insert_audit_log p_user_agent...).
//        String contents are blanked length-preservingly so colons inside
//        template literals don't masquerade as object keys.
function blankStrings(code) {
  // Length-preserving: string/template-literal raw text -> spaces, code kept.
  // Handles nested templates via a mode stack (${...} returns to code mode).
  const out = code.split("");
  const stack = []; // brace depths at which ${ frames close
  let mode = "code";
  let depth = 0;
  let prevSig = ""; // last significant code char (regex-vs-division heuristic)
  let inClass = false;
  const blank = (i) => { if (code[i] !== "\n") out[i] = " "; };
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (mode === "code") {
      // Comments must be blanked too — apostrophes in prose ("don't")
      // would otherwise flip the scanner into string mode and eat braces.
      if (ch === "/" && code[i + 1] === "/") { mode = "linecomment"; blank(i); continue; }
      if (ch === "/" && code[i + 1] === "*") { mode = "blockcomment"; blank(i); continue; }
      // Regex literal vs division: a slash where a value is expected
      // (prev significant char is an operator/opener) starts a regex;
      // otherwise it's division. Without this, /"/g poisons the scanner.
      if (ch === "/" && /[(,=:[!&|?{};+\-*/%<>~^]/.test(prevSig)) { mode = "regex"; inClass = false; blank(i); continue; }
      if (ch === "'") mode = "sq";
      else if (ch === '"') mode = "dq";
      else if (ch === "`") mode = "tpl";
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (stack.length && depth === stack[stack.length - 1]) { stack.pop(); mode = "tpl"; }
      }
      if (!/\s/.test(ch)) prevSig = ch;
    } else if (mode === "regex") {
      blank(i);
      if (ch === "\\") { if (i + 1 < code.length) blank(i + 1); i++; }
      else if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) {
        mode = "code";
        prevSig = ")"; // a regex literal is a value; following / is division
        // blank trailing flags (gimsuy...)
        while (i + 1 < code.length && /[a-z]/.test(code[i + 1])) { i++; blank(i); }
      }
    } else if (mode === "linecomment") {
      if (ch === "\n") mode = "code";
      else blank(i);
    } else if (mode === "blockcomment") {
      blank(i);
      if (ch === "*" && code[i + 1] === "/") { blank(i + 1); i++; mode = "code"; }
    } else if (mode === "sq" || mode === "dq") {
      const q = mode === "sq" ? "'" : '"';
      if (ch === "\\") { blank(i); if (i + 1 < code.length) blank(i + 1); i++; }
      else if (ch === q) mode = "code";
      else blank(i);
    } else if (mode === "tpl") {
      if (ch === "\\") { blank(i); if (i + 1 < code.length) blank(i + 1); i++; }
      else if (ch === "`") mode = "code";
      else if (ch === "$" && code[i + 1] === "{") { stack.push(depth); depth++; mode = "code"; i++; }
      else blank(i);
    }
  }
  return out.join("");
}
function balancedObject(code, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}") { depth--; if (depth === 0) return code.slice(openIdx, i + 1); }
  }
  return null;
}
function literalKeys(objText) {
  const inner = objText.slice(1, -1);
  const parts = [];
  let depth = 0, cur = "";
  for (const ch of inner) {
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  const keys = [];
  for (const part of parts) {
    const seg = part.trim();
    if (!seg || seg.startsWith("...")) continue;
    const m = seg.match(/^(\w+)\s*:/) || seg.match(/^(\w+)$/);
    if (m) keys.push(m[1]);
  }
  return keys;
}
function splitTopLevel(s) {
  const parts = [];
  let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}
function matchingParen(code, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")") { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// Latest RPC signatures from migrations
const rpcSigs = new Map();
const schemaCols = new Map();
{
  const colTypeRe = /^(uuid|text|numeric|bigint|int|integer|boolean|timestamptz|timestamp|date|jsonb|double|character|varchar|serial|smallint|real|money|time)\b/i;
  const skipWords = /^(primary|foreign|unique|check|constraint|like|exclude)$/i;
  for (const f of migrations) {
    const sql = read(path.join("supabase", "migrations", f));
    for (const m of sql.matchAll(/create (?:or replace )?function\s+([\w]+)\s*\(/gi)) {
      const open = sql.indexOf("(", m.index);
      const close = matchingParen(sql, open);
      if (close < 0) continue;
      const names = splitTopLevel(sql.slice(open + 1, close))
        .map((p) => p.trim().split(/\s+/).filter(Boolean))
        .filter((toks) => toks.length >= 2)
        .map((toks) => toks.find((t) => !/^(in|out|inout|variadic)$/i.test(t))?.toLowerCase())
        .filter(Boolean);
      rpcSigs.set(m[1].toLowerCase(), names);
    }
    for (const m of sql.matchAll(/create table (?:if not exists )?([\w]+)\s*\(/gi)) {
      const open = sql.indexOf("(", m.index + m[0].length - 1);
      const close = matchingParen(sql, open);
      if (close < 0) continue;
      const tbl = m[1].toLowerCase();
      if (!schemaCols.has(tbl)) schemaCols.set(tbl, new Set());
      for (const line of sql.slice(open + 1, close).split("\n")) {
        const lm = line.trim().match(/^"?(\w+)"?\s+(\S+)/);
        if (lm && colTypeRe.test(lm[2]) && !skipWords.test(lm[1])) schemaCols.get(tbl).add(lm[1].toLowerCase());
      }
    }
    for (const m of sql.matchAll(/alter table\s+([\w]+)\s+add column (?:if not exists\s+)?"?(\w+)"?/gi)) {
      const tbl = m[1].toLowerCase();
      if (!schemaCols.has(tbl)) schemaCols.set(tbl, new Set());
      schemaCols.get(tbl).add(m[2].toLowerCase());
    }
  }
}

// 10. RPC named-argument check
const rpcProblems = [];
for (const f of jsFiles) {
  const code = read(f);
  const blanked = blankStrings(code);
  for (const m of code.matchAll(/\.rpc\(\s*["']([\w]+)["']\s*,\s*\{/g)) {
    const name = m[1].toLowerCase();
    const braceIdx = blanked.indexOf("{", m.index);
    const obj = braceIdx >= 0 ? balancedObject(blanked, braceIdx) : null;
    if (!obj) continue;
    const line = code.slice(0, m.index).split("\n").length;
    if (!rpcSigs.has(name)) {
      rpcProblems.push(`${f}:${line} rpc '${m[1]}' not defined in migrations`);
      continue;
    }
    const expected = rpcSigs.get(name);
    for (const k of literalKeys(obj)) {
      if (!expected.includes(k.toLowerCase())) rpcProblems.push(`${f}:${line} rpc ${m[1]} bad arg '${k}'`);
    }
  }
}
ok(rpcProblems.length === 0, "RPC named args match migration signatures", rpcProblems.join("; "));

// 11. Insert/upsert/update literal keys vs schema columns
const colProblems = [];
for (const f of jsFiles) {
  const code = read(f);
  const blanked = blankStrings(code);
  for (const m of code.matchAll(/\.from\(\s*["']([\w]+)["']\s*\)\s*\.(insert|upsert|update)\(\s*\{/g)) {
    const tbl = m[1].toLowerCase();
    if (!schemaCols.has(tbl)) continue;
    const braceIdx = blanked.indexOf("{", m.index);
    const obj = braceIdx >= 0 ? balancedObject(blanked, braceIdx) : null;
    if (!obj) continue;
    const line = code.slice(0, m.index).split("\n").length;
    for (const k of literalKeys(obj)) {
      if (!schemaCols.get(tbl).has(k.toLowerCase())) colProblems.push(`${f}:${line} ${tbl}.${m[2]} phantom column '${k}'`);
    }
  }
}
ok(colProblems.length === 0, "Insert/update columns exist in schema", colProblems.join("; "));

// 12. Reports KPI cards use the .kpi-content wrapper (direct label/value
//     children lay out as a flex row — the broken layout this guards).
const reportsSrc = read("uganda-pos-view-reports.js");
ok(
  !/<div class="kpi-card"><div class="label">/.test(reportsSrc) &&
    /<div class="kpi-card"><div class="kpi-content">/.test(reportsSrc),
  "Reports KPI cards use .kpi-content wrapper",
);

// 13. thermalReceiptHtml takes ONE options object ({ sale, business, … }).
//     A positional call thermalReceiptHtml(sale, opts) silently blanked the
//     thermal receipt (it crashed on business.logo_url at the POS).
const thermalBadCalls = [];
for (const f of jsFiles) {
  const code = read(f);
  for (const m of code.matchAll(/(?<!function )thermalReceiptHtml\(/g)) {
    const after = code.slice(m.index + m[0].length).trimStart();
    if (after && !after.startsWith("{")) thermalBadCalls.push(f);
  }
}
ok(thermalBadCalls.length === 0, "thermalReceiptHtml called with an options object", thermalBadCalls.join(", "));

console.log(failures.length === 0 ? "\nAll checks passed." : `\n${failures.length} check(s) FAILED.`);
process.exit(failures.length === 0 ? 0 : 1);
