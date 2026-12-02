# workerd-termux

Run **Cloudflare `workerd` and `wrangler` natively on Termux** (Android `aarch64`) — no Bazel, no V8 build from source.

```
$ npx workerd --version
workerd 2026-09-11

$ npm run dev
[wrangler:info] Ready on http://localhost:8787

$ curl -s localhost:8787/
{"ok":true,"runtime":"workerd on Termux aarch64","path":"/"}
```

`wrangler dev` works. Durable Objects with SQLite work. WebAssembly works. Everything runs on-device, in your phone.

---

## Prerequisites

A Termux install on an `aarch64` Android device, plus:

```sh
pkg install -y nodejs-lts glibc-repo glibc-runner patchelf
```

| Package | Why |
|---|---|
| `nodejs-lts` | Runs wrangler, miniflare and the setup scripts |
| `glibc-repo` + `glibc-runner` | Termux is Bionic; the workerd binary is glibc. This provides the glibc loader |
| `patchelf` | Repoints the binary's ELF interpreter and rpath at Termux's glibc |

Check you are on the right architecture first — this project is `aarch64` only:

```sh
uname -m   # should print aarch64
```

---

## Quick Start

```sh
git clone https://github.com/AadiVIP/workerd-termux.git
cd workerd-termux

npm install                 # patches the workerd package for android/arm64
npm run setup               # downloads + SHA-256 verifies the prebuilt binary

npx workerd --version       # workerd 2026-09-11
```

Then run the bundled **SQLite Durable Object** example:

```sh
npx wrangler dev --local -c examples/durable-object/wrangler.toml
```

In another shell:

```sh
curl -s localhost:8787/     # {"hits":1,"storage":"sqlite durable object"}
curl -s localhost:8787/     # {"hits":2,...}
curl -s localhost:8787/     # {"hits":3,...}
```

The counter incrementing across requests exercises V8 isolates, the module
loader, and the SQLite storage stack — i.e. enough that a broken runtime shows
up immediately.

Or run the simple worker in `src/`:

```sh
npm run dev
curl -s localhost:8787/hello
```

### Setup commands

```sh
npm run setup -- --check    # report what is installed, change nothing
npm run setup -- --version 1.20260911.1   # pin a different release
```

Both scripts are idempotent — re-running them is free.

---

## Why Stock `workerd` Fails on Android (39-bit VA vs. TCMalloc)

The obvious route — download `workerd-linux-arm64.gz` from the official Cloudflare release and run it through Termux's glibc layer — fails at startup:

```
MmapAligned() failed - unable to allocate with tag (hint=0x..., size=1073741824,
alignment=1073741824) - is something limiting address placement?
Note: the allocation may have failed because TCMalloc assumes a 48-bit virtual
address space size
```

This is [cloudflare/workerd#5020][issue]. The stock Linux ARM64 binary links **TCMalloc configured for a 48-bit address space**, but Android `aarch64` kernels expose only **39 bits** of user address space.

TCMalloc reserves each 1 GiB arena with `MAP_FIXED_NOREPLACE` at a random 48-bit hint, then insists the kernel placed it at *exactly* that address. It never can. After 1000 retries it aborts.

Android also silently ignores `MAP_FIXED_NOREPLACE` (added to the kernel long after the 39-bit VA limit), so the hint gets *relocated* instead of refused — which TCMalloc treats as failure and unmaps, discarding every otherwise-good mapping.

### What does not work

Binary-patching TCMalloc's constants. This is a real dead end, and worth recording so nobody repeats it:

- Patching the hint-equality test (`cmp x0, x8` → `cmn x0, #1`) gets past the allocation loop.
- Then TCMalloc computes its memory tag as bits `[42:44]` of the address. Those bits are above the 39-bit ceiling. Zeroing the tag, or narrowing the hint mask to fit below `2^39`, breaks the free path and it dies with `ReportCorruptedFree: Attempted to free corrupted pointer`.
- The reason is structural: TCMalloc needs a 1 GiB arena **plus three tag bits above it**, all inside the address space. At 39 bits there is no room.

`--version` will print happily with those patches. The runtime crashes the moment an isolate is created. Don't ship it.

### What works

Build (or fetch) workerd with TCMalloc **disabled**, so it uses the C library allocator. That is the flag workerd's own sanitizer configs use:

```
--@workerd//src/workerd/server:use_tcmalloc=False
```

A prebuilt no-tcmalloc Linux ARM64 binary is published at [coolcomfort/workerd-android-arm64][prebuilt]. This repo pins the exact workerd version that build targets, so the two always agree.

---

## Pinned Version Matrix

Three things must agree, or wrangler rejects the runtime with a compatibility-date error:

| Component | Value | Where |
|---|---|---|
| `wrangler` | `4.131.1` | `package.json` |
| `workerd` | `1.20260911.1` | `package.json` → `overrides` |
| Prebuilt binary | `v1.20260911.1-notcmalloc` | `scripts/setup-workerd.cjs` |
| `compatibility_date` | `2026-09-11` | `wrangler.toml` |

`wrangler@4.131.1` is the release that pins exactly `workerd@1.20260911.1`, which is the version the no-tcmalloc build exists for. Bumping any one of these without the others breaks the triad and you get:

```
This Worker requires compatibility date "X", but the newest date supported by
this server binary is "Y"
```

Also keep `compatibility_date` no later than the date the binary supports (`2026-09-11` here, with a ceiling of `2026-09-18`).

---

## How the Pieces Fit

```
wrangler dev
   └─ miniflare
        └─ require("workerd")            ← node_modules/workerd/lib/main.js
             └─ generateBinPath()        ← patched: returns binaryPath early
                  └─ node_modules/workerd/bin/workerd
                       └─ unset LD_PRELOAD
                            └─ exec $PREFIX/opt/workerd/workerd.bin
                                 └─ $PREFIX/glibc/lib/ld-linux-aarch64.so.1
```

**Why `unset LD_PRELOAD`:** Termux exports `libtermux-exec-ld-preload.so` (a Bionic library) into every shell. A glibc process that inherits it fails to load. The wrapper clears it before `exec`.

**Why `patchelf`:** the binary ships with interpreter `/lib/ld-linux-aarch64.so.1` and no rpath. Neither exists on Android. `patchelf` repoints the interpreter at Termux's glibc and sets the rpath so `libc.so.6` and friends resolve.

**Why the Node patch:** upstream resolves a prebuilt package from a table keyed on `${process.platform} ${arch} ${endianness}`. Android yields `android arm64 LE`, which is not in the table, so it throws `Unsupported platform: android arm64 LE`. The patch adds an early return for that key and for `$WORKERD_BINARY_PATH`.

The patch is rewritten in place on every install and marked with a sentinel comment, so it survives `rm -rf node_modules` and never double-applies.

All paths resolve `$PREFIX` dynamically, falling back to `/data/data/com.termux/files/usr` if the variable is absent.

---

## Files

| Path | Purpose |
|---|---|
| `scripts/setup-workerd.cjs` | Download, SHA-256 verify, install, `patchelf`, write wrapper |
| `scripts/fix-workerd-termux.cjs` | Patch `node_modules/workerd` for `android`/`arm64` |
| `src/index.js` | Minimal hello worker |
| `examples/durable-object/` | Durable Object + SQLite demo |
| `wrangler.toml` | Worker config |

Nothing binary is committed. `scripts/setup-workerd.cjs` fetches and verifies the runtime on first setup.

---

## Troubleshooting

**`invalid ELF header` when running the binary directly**
Termux binaries are Bionic; workerd is glibc. Use the wrapper (`workerd`) or run through `grun`. Never run the raw binary bare.

**`Unsupported platform: android arm64 LE`**
`postinstall` did not run. Run `node scripts/fix-workerd-termux.cjs`.

**`MmapAligned() failed ... 48-bit virtual address space`**
You are running a TCMalloc build. Re-run `npm run setup` to get the no-tcmalloc one.

**`This Worker requires compatibility date "X" ...`**
Lower `compatibility_date` in `wrangler.toml` to the date the binary supports.

**`npm warn install-scripts ... blocked`**
npm 11+ blocks install scripts by default. This repo's own `postinstall` is a top-level script and does run; the warning refers to the upstream `workerd` and `esbuild` postinstalls, which this repo deliberately does not need.

**Everything is slow on first run**
The binary is ~159 MB and gets SHA-256 verified. First setup takes a while on mobile data. Subsequent runs are instant.

---

## License

MIT

---

[issue]: https://github.com/cloudflare/workerd/issues/5020
[prebuilt]: https://github.com/coolcomfort/workerd-android-arm64/releases
