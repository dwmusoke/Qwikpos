// Qwickpos repo checks — dependency-free, run via `npm test` (and in CI).
//
// Guards the invariants that have actually broken before:
//   * JS syntax (node --check on every root module + service worker)
//   * Service-worker precache covers every app JS file and every entry exists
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

// 2. Service worker precache completeness
const sw = read("uganda-pos-sw.js");
const shellEntries = [...sw.matchAll(/"\.\/([^"]+)"/g)].map((m) => m[1]);
const missingOnDisk = shellEntries.filter((e) => e !== "" && !exists(e));
ok(missingOnDisk.length === 0, "SW precache entries exist on disk", missingOnDisk.join(", "));
// Sandbox views are loaded by the standalone sandbox.html, not the app SW.
const SW_EXCLUDE = new Set(["uganda-pos-view-sandbox-admin.js", "uganda-pos-view-sandbox-docs.js"]);
const notPrecached = jsFiles.filter(
  (f) =>
    f !== "uganda-pos-sw.js" &&
    !SW_EXCLUDE.has(f) &&
    !shellEntries.includes(f),
);
ok(notPrecached.length === 0, "SW precache covers all app JS", notPrecached.join(", "));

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

console.log(failures.length === 0 ? "\nAll checks passed." : `\n${failures.length} check(s) FAILED.`);
process.exit(failures.length === 0 ? 0 : 1);
