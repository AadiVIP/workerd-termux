#!/usr/bin/env node
/**
 * Make the `workerd` npm package usable on Termux (Android aarch64).
 *
 * WHY THIS EXISTS
 * ---------------
 * Upstream `workerd` resolves a prebuilt binary from an optional dependency
 * such as @cloudflare/workerd-linux-arm64, keyed on
 * `${process.platform} ${os.arch()} ${os.endianness()}`. Android reports
 * "android arm64 LE", which is not in its table, so both lib/main.js and
 * install.js throw:
 *
 *     Error: Unsupported platform: android arm64 LE
 *
 * There is no Cloudflare build for Termux (cloudflare/workerd#5020), so this
 * script points the package at the binary that `scripts/setup-workerd.cjs`
 * provisions behind the Termux glibc layer.
 *
 * WHAT IT CHANGES
 * ---------------
 *   1. node_modules/workerd/bin/workerd
 *        Replaced with the Termux launcher wrapper, so `npx workerd`, miniflare
 *        and wrangler all exec a working binary.
 *
 *   2. node_modules/workerd/lib/main.js
 *        pkgAndSubpathForCurrentPlatform() returns `binaryPath` for
 *        android/arm64 (and for $WORKERD_BINARY_PATH on any platform), and
 *        generateBinPath() returns that path before touching require.resolve().
 *
 *   3. node_modules/workerd/install.js
 *        Same short-circuit in its own copy of the resolver.
 *
 * Both edits are marked with a sentinel comment and are idempotent, so the
 * script can run on every `npm install` (that is what `postinstall` does).
 * Because it rewrites the installed package in place rather than storing a
 * patch file, it keeps working when npm replaces node_modules wholesale.
 *
 * Usage:
 *   node scripts/fix-workerd-termux.cjs            # patch in place
 *   node scripts/fix-workerd-termux.cjs --check    # report, change nothing
 *   node scripts/fix-workerd-termux.cjs --optional # warn instead of failing
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const PKG_DIR = path.join(__dirname, "..", "node_modules", "workerd");
const MARKER = "// [termux-workerd] patched platform resolution";
const VERSION_RE = /^workerd \d{4}-\d{2}-\d{2}$/;

const checkOnly = process.argv.includes("--check");
const optional = process.argv.includes("--optional");

const log = (msg) => console.log(`[workerd-termux] ${msg}`);
const warn = (msg) => console.warn(`[workerd-termux] ${msg}`);

function bail(msg) {
  if (optional) {
    warn(msg);
    warn("run `npm run setup:workerd` once the prerequisites are installed");
    process.exit(0);
  }
  console.error(`[workerd-termux] ${msg}`);
  process.exit(1);
}

/**
 * Resolve Termux's $PREFIX.
 *
 * $PREFIX is always set inside any Termux shell, but it can be missing when npm
 * scripts are invoked from an unusual parent process. Fall back to the stock
 * install location so the scripts still work in that case.
 */
function termuxPrefix() {
  if (process.env.PREFIX) return process.env.PREFIX;
  const fallback = "/data/data/com.termux/files/usr";
  return fs.existsSync(fallback) ? fallback : null;
}

/** Candidates in priority order; first one that prints a version wins. */
function candidates() {
  const list = [];
  if (process.env.WORKERD_BINARY_PATH) list.push(process.env.WORKERD_BINARY_PATH);
  const prefix = termuxPrefix();
  if (prefix) list.push(path.join(prefix, "bin", "workerd"));
  list.push(path.join(PKG_DIR, "bin", "workerd"));
  return list;
}

/** Find a runnable workerd, or null. */
function locateBinary() {
  for (const c of candidates()) {
    try {
      if (!fs.existsSync(c)) continue;
      // Never inherit Bionic's LD_PRELOAD into a glibc child process.
      const out = execFileSync(c, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 60_000,
        env: { ...process.env, LD_PRELOAD: "" },
      }).trim();
      if (VERSION_RE.test(out)) return { path: c, version: out };
    } catch {
      // not usable - try the next candidate
    }
  }
  return null;
}

/** The short-circuit block injected after each function's opening brace. */
function androidBlock(indent) {
  const i = indent;
  return [
    `${i}${MARKER}`,
    `${i}// Termux/Android aarch64 has no prebuilt package upstream; use the`,
    `${i}// locally provisioned glibc build instead of throwing.`,
    `${i}if (process.env.WORKERD_BINARY_PATH) {`,
    `${i}  return { pkg: null, subpath: null, binaryPath: process.env.WORKERD_BINARY_PATH };`,
    `${i}}`,
    `${i}if (process.platform === "android" && import_os.default.arch() === "arm64") {`,
    `${i}  return {`,
    `${i}    pkg: null,`,
    `${i}    subpath: null,`,
    `${i}    binaryPath: import_path.default.join(__dirname, "..", "bin", "workerd"),`,
    `${i}  };`,
    `${i}}`,
  ].join("\n");
}

/**
 * Rewrite pkgAndSubpathForCurrentPlatform (and, in lib/main.js,
 * generateBinPath) so Android arm64 resolves to the local binary.
 */
function patchSource(file) {
  const rel = path.relative(process.cwd(), file);
  if (!fs.existsSync(file)) {
    log(`skip (missing): ${rel}`);
    return false;
  }

  let src = fs.readFileSync(file, "utf8");
  if (src.includes(MARKER)) {
    log(`already patched: ${rel}`);
    return false;
  }

  const anchor = "function pkgAndSubpathForCurrentPlatform() {";
  const at = src.indexOf(anchor);
  if (at === -1) {
    bail(`cannot find ${anchor} in ${rel} - the workerd package layout changed`);
  }
  src = src.slice(0, at + anchor.length) + "\n" + androidBlock("  ") + src.slice(at + anchor.length);

  // lib/main.js also needs generateBinPath() to honour binaryPath early,
  // because the unpatched version calls require.resolve(`${pkg}/${subpath}`)
  // with pkg === null.
  const genAnchor = "function generateBinPath() {";
  const genAt = src.indexOf(genAnchor);
  if (genAt !== -1) {
    const early = [
      "function generateBinPath() {",
      `  ${MARKER}`,
      "  {",
      "    const early = pkgAndSubpathForCurrentPlatform();",
      "    if (early.binaryPath) return { binPath: early.binaryPath };",
      "  }",
    ].join("\n");
    src =
      src.slice(0, genAt) +
      early +
      src.slice(genAt + genAnchor.length);
  }

  if (checkOnly) {
    log(`would patch: ${rel}`);
    return true;
  }

  fs.writeFileSync(file, src);
  log(`patched: ${rel}`);
  return true;
}

function main() {
  if (!fs.existsSync(PKG_DIR)) {
    bail("node_modules/workerd not found - run `npm install` first");
  }

  // The source patches are independent of whether a binary exists yet, so they
  // are applied first. That way a fresh clone is already patched and only needs
  // `npm run setup:workerd` to drop the binary in place.
  const patchMain = path.join(PKG_DIR, "lib", "main.js");
  const patchInstall = path.join(PKG_DIR, "install.js");

  const bin = locateBinary();

  if (!bin) {
    if (checkOnly) {
      log("no runnable workerd found (run `npm run setup:workerd`)");
      patchSource(patchMain);
      patchSource(patchInstall);
      return;
    }
    // Not fatal: `npm install` must succeed on a fresh clone before the binary
    // has been provisioned. Patch what we can and explain the next step.
    warn("no runnable workerd binary found yet.");
    warn("provision one with: npm run setup:workerd");
    patchSource(patchMain);
    patchSource(patchInstall);
    warn("source patched - re-run `npm run setup:workerd` to finish setup");
    return;
  }

  log(`using binary: ${bin.path} (${bin.version})`);

  if (checkOnly) {
    const pkgBin = path.join(PKG_DIR, "bin", "workerd");
    const installed =
      fs.existsSync(pkgBin) && fs.readFileSync(pkgBin, "utf8").includes("Termux");
    log(`bin/workerd is Termux wrapper: ${installed ? "yes" : "no"}`);
    patchSource(patchMain);
    patchSource(patchInstall);
    return;
  }

  // Point the package's own bin at the working launcher, so `npx workerd`,
  // miniflare and wrangler all agree on one binary.
  const pkgBin = path.join(PKG_DIR, "bin", "workerd");
  fs.mkdirSync(path.dirname(pkgBin), { recursive: true });
  if (path.resolve(bin.path) !== path.resolve(pkgBin)) {
    fs.copyFileSync(bin.path, pkgBin + ".tmp");
    fs.renameSync(pkgBin + ".tmp", pkgBin);
    log(`installed ${path.relative(process.cwd(), pkgBin)}`);
  }
  fs.chmodSync(pkgBin, 0o755);

  patchSource(patchMain);
  patchSource(patchInstall);

  // Prove the whole chain resolves before declaring success.
  try {
    const out = execFileSync(
      process.execPath,
      ["-e", "process.stdout.write(require('workerd').version)"],
      {
        cwd: path.join(__dirname, ".."),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 120_000,
      }
    ).trim();
    log(`verified: require('workerd').version === ${out}`);
  } catch (e) {
    bail(`require('workerd') still fails: ${(e.stderr || e.message || "").trim()}`);
  }

  log("done");
}

main();
