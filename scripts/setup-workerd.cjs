#!/usr/bin/env node
/**
 * Provision a runnable workerd for Termux (Android aarch64).
 *
 * WHY THIS EXISTS
 * ---------------
 * Cloudflare does not ship a Termux build (cloudflare/workerd#5020). The stock
 * linux-arm64 binary links TCMalloc compiled for a 48-bit address space, while
 * Android aarch64 kernels expose 39 bits of user address space. TCMalloc
 * reserves each 1 GiB arena with MAP_FIXED_NOREPLACE at a random 48-bit hint and
 * then requires the kernel to place it at exactly that address, so startup dies
 * with:
 *
 *     MmapAligned() failed - unable to allocate with tag (hint=0x..., size=1073741824,
 *     alignment=1073741824)
 *     ... TCMalloc assumes a 48-bit virtual address space size ...
 *
 * Patching TCMalloc's address/tag constants is a dead end: the memory tag lives
 * in bits 42-44 of the address, and on a 39-bit VA there is no room for a 1 GiB
 * arena plus its tag below the ceiling. That path gets `--version` working and
 * then crashes on isolate creation. The workerd maintainers say the same.
 *
 * The clean fix is a build with TCMalloc disabled, so the C library allocator
 * is used. `--@workerd//src/workerd/server:use_tcmalloc=False` is the flag
 * workerd's own sanitizer configs use. This script fetches such a build, or
 * builds one, then installs it behind the Termux glibc layer.
 *
 * WHAT IT PRODUCES
 * ----------------
 *   $PREFIX/opt/workerd/workerd.bin   glibc-linked binary, patched interpreter
 *   $PREFIX/bin/workerd               shell wrapper that clears Bionic LD_PRELOAD
 *
 * Usage:
 *   node scripts/setup-workerd.cjs                 # provision (idempotent)
 *   node scripts/setup-workerd.cjs --version X     # pick a workerd version
 *   node scripts/setup-workerd.cjs --check         # report status only
 */
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const https = require("https");
const crypto = require("crypto");
const { execFileSync, spawnSync } = require("child_process");

// Default target: the release the Termux-oriented no-tcmalloc build exists for.
// Keep this in sync with the `workerd` version wrangler resolves (package.json
// `overrides`), otherwise wrangler will complain about the compatibility date.
const DEFAULT_VERSION = "1.20260911.1";

const RELEASE_REPO = "coolcomfort/workerd-android-arm64";
const ASSET = (v) => `workerd-linux-arm64-notcmalloc-v${v}.tgz`;
const RELEASE_URL = (v) =>
  `https://github.com/${RELEASE_REPO}/releases/download/v${v}-notcmalloc/${ASSET(v)}`;
const SUMS_URL = (v) =>
  `https://github.com/${RELEASE_REPO}/releases/download/v${v}-notcmalloc/SHA256SUMS`;

const log = (m) => console.log(`[setup-workerd] ${m}`);
const die = (m) => {
  console.error(`[setup-workerd] ${m}`);
  process.exit(1);
};

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

/**
 * Resolve Termux's $PREFIX.
 *
 * $PREFIX is set in every Termux shell, but npm scripts can be launched from a
 * parent process that lacks it. Fall back to the stock install location, which
 * also covers forks only differing by package name (Termux, Termux:X11, etc. all
 * use /data/data/<package>/files/usr).
 */
const DEFAULT_PREFIX = "/data/data/com.termux/files/usr";

function prefix() {
  if (process.env.PREFIX) return process.env.PREFIX;
  if (fs.existsSync(DEFAULT_PREFIX)) return DEFAULT_PREFIX;
  die(
    "$PREFIX is not set and the default Termux prefix does not exist.\n" +
      "  This script expects to run inside Termux (Android aarch64)."
  );
}

function fetchTo(url, dest, redirects = 0) {
  if (redirects > 8) return Promise.reject(new Error("too many redirects"));
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "user-agent": "workerd-termux-setup" } }, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307) {
          res.resume();
          return fetchTo(res.headers.location, dest, redirects + 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on("finish", () => out.close(() => resolve()));
        out.on("error", reject);
      })
      .on("error", reject);
  });
}

function fetchText(url, redirects = 0) {
  if (redirects > 8) return Promise.reject(new Error("too many redirects"));
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "user-agent": "workerd-termux-setup" } }, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307) {
          res.resume();
          return fetchText(res.headers.location, redirects + 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve(body));
      })
      .on("error", reject);
  });
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Report what is already installed, if anything. */
function currentVersion(bin) {
  try {
    const out = execFileSync(bin, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 60_000,
      env: { ...process.env, LD_PRELOAD: "" },
    }).trim();
    return out;
  } catch {
    return null;
  }
}

/**
 * Turn a package version into the date string the binary prints.
 * 1.20260911.1 -> "2026-09-11"
 */
function versionDate(version) {
  const m = /^1\.(\d{4})(\d{2})(\d{2})\.\d+$/.exec(version);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : version;
}

function requireTools() {
  const missing = [];
  for (const tool of ["patchelf", "tar"]) {
    const r = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
    if (r.status !== 0) missing.push(tool);
  }
  if (missing.length) {
    die(
      `missing required tools: ${missing.join(", ")}\n` +
        `  run: pkg install -y ${missing.join(" ")}`
    );
  }
}

function checkGlibc() {
  const p = prefix();
  const interp = path.join(p, "glibc", "lib", "ld-linux-aarch64.so.1");
  if (!fs.existsSync(interp)) {
    die(
      "Termux glibc layer not found.\n" +
        "  run: pkg install -y glibc-repo && pkg install -y glibc-runner"
    );
  }
  return interp;
}

function writeWrapper(binDir) {
  const p = prefix();
  const wrapper = path.join(p, "bin", "workerd");
  // Resolve `sh` from the live prefix rather than hardcoding the stock path, so
  // this works on Termux forks that use a different package name.
  const sh = path.join(p, "bin", "sh");
  const shebang = fs.existsSync(sh) ? sh : "/bin/sh";
  const body = `#!${shebang}
# workerd launcher for Termux (Android aarch64).
#
# The binary is a glibc-linked Linux ARM64 build, so it runs through Termux's
# glibc layer. Termux exports a Bionic LD_PRELOAD (libtermux-exec-ld-preload.so)
# into every shell; that library must not leak into a glibc process, so it is
# cleared before exec.
unset LD_PRELOAD
exec ${path.join(binDir, "workerd.bin")} "$@"
`;
  fs.writeFileSync(wrapper, body);
  fs.chmodSync(wrapper, 0o755);
  log(`wrapper: ${wrapper}`);
}

function patchInterpreter(file, interp) {
  const p = prefix();
  execFileSync("patchelf", [
    "--set-interpreter", interp,
    "--set-rpath", path.join(p, "glibc", "lib"),
    file,
  ]);
  log("patched ELF interpreter + rpath for Termux glibc");
}

async function main() {
  const wantVersion = arg("version", DEFAULT_VERSION);
  const checkOnly = process.argv.includes("--check");
  const p = prefix();
  const binDir = path.join(p, "opt", "workerd");
  const binPath = path.join(binDir, "workerd.bin");

  const existing = currentVersion(binPath);
  if (checkOnly) {
    log(`target version: ${wantVersion}`);
    log(`binary: ${fs.existsSync(binPath) ? binPath : "(missing)"}`);
    log(`reported: ${existing ?? "not runnable"}`);
    const wrapper = path.join(p, "bin", "workerd");
    log(`wrapper: ${fs.existsSync(wrapper) ? wrapper : "(missing)"}`);
    return;
  }

  if (existing && existing.includes(versionDate(wantVersion))) {
    log(`already provisioned: ${existing}`);
    writeWrapper(binDir);
    return;
  }

  checkGlibc();
  requireTools();
  fs.mkdirSync(binDir, { recursive: true });

  // 1. Download the no-tcmalloc build.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "workerd-"));
  const tgz = path.join(tmpDir, ASSET(wantVersion));
  log(`downloading ${wantVersion} (no-tcmalloc, linux-arm64)`);
  try {
    await fetchTo(RELEASE_URL(wantVersion), tgz);
  } catch (e) {
    die(
      `download failed: ${e.message}\n` +
        `  no prebuilt no-tcmalloc build for ${wantVersion}.\n` +
        `  options:\n` +
        `    - pick a version that has one: node scripts/setup-workerd.cjs --version 1.20260911.1\n` +
        `    - or build one with: bazel build --@workerd//src/workerd/server:use_tcmalloc=False ...\n` +
        `      (see README.md, "What works")`
    );
  }

  // 2. Verify against the published checksum when available.
  try {
    const sums = await fetchText(SUMS_URL(wantVersion));
    const want = sums
      .split("\n")
      .map((l) => l.trim().split(/\s+/))
      .find((parts) => parts[1] === ASSET(wantVersion));
    if (want) {
      const got = sha256(tgz);
      if (got !== want[0]) die(`checksum mismatch\n  expected ${want[0]}\n  got      ${got}`);
      log(`checksum ok (${got.slice(0, 16)}...)`);
    }
  } catch (e) {
    log(`checksum unavailable, skipping verification (${e.message})`);
  }

  // 3. Extract and install.
  execFileSync("tar", ["xzf", tgz, "-C", tmpDir]);
  const extracted = path.join(tmpDir, "workerd");
  if (!fs.existsSync(extracted)) die("archive did not contain a workerd binary");

  fs.copyFileSync(extracted, binPath);
  fs.chmodSync(binPath, 0o755);
  log(`installed ${binPath}`);

  // 4. Point it at Termux's glibc.
  patchInterpreter(binPath, checkGlibc());

  // 5. Wrapper on PATH.
  writeWrapper(binDir);

  // 6. Prove it runs.
  const got = currentVersion(binPath);
  if (!got) die("provisioned binary does not run - check the glibc layer");
  log(`verified: ${got}`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
  log("done");
}

main().catch((e) => die(e.stack || e.message));
