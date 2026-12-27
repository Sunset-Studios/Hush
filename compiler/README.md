# hushc

Phase 1 compiles a directory of Markdown into one native Apple Silicon CLI.
Each operation accepts two signed 64-bit integers and returns one integer or
an error. Generated functions are independent leaves. The Rust runtime handles
dispatch, parsing, output and exit codes. The executable runs without Hush.

## First run

Use an Apple Silicon terminal with Rust 1.89 or newer and Apple Command Line
Tools (`xcode-select --install` if missing). Run from the Hush checkout.

```sh
xcrun --find clang
cargo test --locked --manifest-path compiler/Cargo.toml
cargo install --locked --path compiler
hushc build compiler/examples/calculator
compiler/examples/calculator/build/calculator multiply 12 8
hushc run compiler/examples/calculator -- divide -9 2
hushc inspect compiler/examples/calculator
```

Expect 96 and -4. Errors go to stderr with exit code 1. The offline CLI
recognizes the exact headings, invariant phrases and examples shown in
[the calculator](examples/calculator/Arithmetic.md). It has built-in assembly
templates for add, subtract, multiply, divide and modulus. Add this section
to Arithmetic.md and build again to see reuse.

```md
## modulus

- 10 3 -> 1
- 10 0 -> division_by_zero
```

## Use your Hush model

Run this branch of Hush. The desktop gateway launches `~/.cargo/bin/hushc`
or the absolute path in `HUSHC_BIN`. Create a separate project folder with
these two files and select that folder in Hush.

**Application.md**

> Build a CLI called bounds. Its maximum operation prints the larger
> of two signed integers. If both are equal return that value.

**Examples.md**

> maximum -10 -3 gives -3. maximum 7 7 gives 7. maximum 12 2 gives 12.

Send `/hushc build` as the entire project task, then `/hushc run maximum -10 -3`.
Use a normal Hush task to edit the specs between builds. The compiler reads
up to 64 UTF-8 .md files totaling 64 KiB recursively, skipping symlinks,
hidden names, build, target, dist and node_modules. Only use trusted project
directories. The selected provider receives the documents, previous manifest
and relevant diagnostics. Model usage can incur charges. Stop cancels the turn.

| Command | Behavior |
| --- | --- |
| `/hushc emit` | Analyze and emit assembly without assembling or executing. Works on Linux too. |
| `/hushc build` | Assemble with xcrun clang, link with rustc, check each function and the final binary, then replace build/NAME. |
| `/hushc test` | Perform the same checked build, including cached functions. |
| `/hushc rebuild` | Bypass model and object caches, retaining regression tests. |
| `/hushc run OP A B` | Build and execute the checked binary. |

Inspect .hush/manifest.json, .hush/history, .hush/*.s and .hush/cases in
the project. Emit only checks instruction grammar. Some operand combinations
can still be rejected by Clang. Unchanged inputs reuse the manifest and
function contracts. Changing models alone does not invalidate them.
Object files are cached by assembly and toolchain in ~/.hushc-objects.
Keep .hush and build out of version control. To intentionally discard prior
examples, back up .hush and move it outside the project before rebuilding.

## Correctness limits

The gateway requests JSON without tools. Rust checks the manifest, merges
previous examples by operation id, and freezes them during up to three
repairs. Rejected candidates leave the previous executable in place.
The five reserved arithmetic names also run 10,000 deterministic differential
cases each against Rust checked operations. Other operations rely on model
interpretation of examples and invariants. Inspect the manifest for omissions,
changed ids and unsupported assumptions. These checks are not formal proofs.

The emitter permits up to 256 lines per operation, local branches, no memory
access or calls, and 65,534 executed branches. x0 and x1 hold inputs and
return the value and status. x9–x15 are scratch registers. Status 1 means
division by zero, 2 overflow and 3 branch exhaustion. Verification runs in
a subprocess with a five-second timeout. This is not an OS sandbox.

## Development checks

```sh
cargo build --locked --manifest-path compiler/Cargo.toml
HUSHC_BIN="$PWD/compiler/target/debug/hushc" node --test tools/tests/hushc.test.js
```

The gateway tests use scripted model completions and the real compiler.
Native checks additionally require an ARM64 Mac.

## Live Apple Silicon test

On an ARM64 Mac with Hush dependencies installed, run from the repository root.

```sh
cargo build --locked --manifest-path compiler/Cargo.toml
bash tools/tests/hushc_live.sh
```

The test downloads a pinned llama.cpp build and roughly 2 GB of Qwen2.5-Coder
3B weights, checks both SHA-256 digests and starts a local server on port 18085.
It runs the Hush gateway against the local endpoint directly and then through
an isolated LiteLLM installation. Each run copies the two
[bounds specifications](examples/bounds/) into a fresh project and sends
`/hushc build`. It checks the resulting Mach-O executable against 49 separate
input pairs. It does not use an account or a saved provider. The test removes
the temporary project, server and weights when done.

The emitter owns the status register on return. `ret` returns a successful
result from x0. `ret_zero_divisor` and `ret_overflow` clear x0 and return the
corresponding error status. These return forms are expanded before assembly.
