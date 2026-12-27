# hushc

Turn Markdown into a command-line program for an Apple Silicon Mac. Once
built, the program runs on its own without Hush, a model, or a network.

**Start here** if you want to [try it offline](#1-try-it-offline) or
[compile your own prose with Hush](#2-compile-prose-with-hush).

## 1. Try it offline

Use an ARM64 Mac with Rust 1.89+ and Apple's Command Line Tools. If
`xcrun --find clang` fails, run `xcode-select --install` first.

Run these commands from the **Hush repository root** on the
`experimental/hushc-phase1` branch.

```sh
cargo install --locked --path compiler --force
hushc build compiler/examples/totals
compiler/examples/totals/build/totals sum '[4,-2,7]'
```

You should see **`[4, 2, 9]`**. Each value is the sum so far. Quote the
array in your terminal so the shell passes it as one argument.

The [totals example](examples/totals/Program.md) also defines `pairs`.
Try the same input with both operations to see how they differ.

| Operation | What happens at the third value | Result |
| --- | --- | --- |
| `sum` | Add the running total 2 to 7 | `[4, 2, 9]` |
| `pairs` | Add the original neighbor −2 to 7 | `[4, 2, 5]` |

The offline compiler reads a small set of exact Markdown headings. It
supports `add`, `subtract`, `multiply`, `divide` and `modulus`, plus
`## name = scan helper` and `## name = adjacent helper`. For natural
language, use the Hush panel.

## 2. Compile prose with Hush

1. Install hushc with the Cargo command above. [Start Hush and connect a model](../README.md#run-hush).
2. In **Add project**, select just [compiler/examples/records](examples/records/).
   Hush sends eligible Markdown, previous specifications and relevant
   diagnostics to your chosen provider. Model calls may cost money.
3. Send `/hushc build` as a project task. Wait for **Verified**.
4. Send `/hushc run lows [7, 4, 6, -2, 8]` without shell quotes.

The expected result is **`[7, 4, 4, -2, -2]`**. The 6 leaves the running
low at 4. Once −2 appears, later values must be smaller to change it.

The entire source consists of [Compare.md](examples/records/Compare.md),
which defines the two-number minimum, and [Readings.md](examples/records/Readings.md),
which describes the running low. Hush asks a model to identify the operations,
choose the loop and generate the helper's ARM64 instructions. Rust emits
the scan loop, checked memory accesses and calls to that helper.

Run the finished program directly from the repository root.

```sh
compiler/examples/records/build/records lows '[9,3,8,1]'
# [9, 3, 3, 1]
```

### Write your own example

Copy the two Markdown files into an empty folder. Change the program and
operation names, explain what should happen, and give concrete examples.
Use one array operation per document. Put the input and expected output on
one line, for example `[3, 1, 5] becomes [3, 1, 1]`. The compiler uses
these written pairs in preference to model-suggested array tests.

Select that folder in Hush and send `/hushc build`. Check the inferred
operations and tests in `.hush/manifest.json` before relying on the result.

## 3. Build a spatial grid

After installing the compiler and connecting a model, select
[examples/spatial](examples/spatial) as your Hush project. The three files
describe a point, the cell calculation and a sample query in ordinary prose.
Send these two project tasks in order.

```text
/hushc build
/hushc run grid [1,0,0,42,1,3,7,9,2,1,1,2,4,0]
```

You should get **`[2, 42, 9, 0]`**. The first lookup finds two points in
the same 4 × 8 cell. The second lookup lands in the empty cell to its right.
The input is a sequence of commands, all within one invocation.

| Command | Effect |
| --- | --- |
| `1, x, y, id` | Insert a point. Keep duplicates in insertion order. |
| `2, x, y` | Append the match count and IDs for this cell to the output. |
| `3` | Release all buckets and start an empty grid. Keep earlier results. |

Try a negative coordinate directly from the repository root after building.

```sh
compiler/examples/spatial/build/atlas grid '[1,-1,-8,17,2,-4,-1]'
```

The result is `[1, 17]`. The model chooses the ordered fields, key functions
and result field, then writes the ARM64 for `column` and `row`. Inspect
`.hush/manifest.json`, `.hush/column.s` and `.hush/row.s` in the project.
The compiler generates a Rust record with C layout and uses a hash map of
growable record vectors. Storage lasts until clear or process exit.

For your own record index, describe the index and record together, name
each key function, and put a sample stream and expected output on one line.
Use one record type with up to 32 signed integer fields and one index per
prose project. Inserts follow field order and lookups follow key order.
Input and output each have a 16,384-integer limit. This supports exact
bucket lookups. Range queries and arbitrary heap objects are outside this version.

### Use records outside a grid

For an in-place array transform, describe the temporary record fields and
when the table should grow or shrink. The manifest names the type in
`structures` and selects it with the custom kernel’s `scratch` property.
Each kernel owns one initially empty table. Its generated instructions can
resize it at runtime and read or write individual fields.

| Instruction | Effect |
| --- | --- |
| `resize x9` | Set the record count to the value in x9, preserving the prefix and zeroing new fields. |
| `put x0, x9, weight` | Write x0 into the weight field of record x9. |
| `get x0, x9, weight` | Read that field into x0. |
| `resize xzr` | Release the table. Return from the kernel also frees it. |

The compiler resolves field offsets and checks every access. Negative sizes
and counts above 16,384 fail. Generated code cannot see heap addresses.

## 4. Build a BVH from prose

Select [examples/bvh](examples/bvh) as a dedicated Hush project. The four
documents describe a record, a recursive builder, a recursive point query
and the entry function. Send each task separately.

```text
/hushc build
/hushc run run [4,5,4,5,8,7,4,5]
```

The first `run` is the Hush command and the second names the entry function.
The first pair is the query. The remaining points are (4,5), (8,7) and
(4,5), so the expected output is **`[2]`**. Once built, try an empty query
result from the repository root.

```sh
HUSHC_TRACE=1 compiler/examples/bvh/build/program run '[9,9,0,0,2,2]'
```

The output is `[0]`. The optional trace on stderr shows three allocated
records and just one call to `count`. The root rejects the query before
either child is visited. Trace links are one-based allocation numbers
with zero for null. This is a 2D point hierarchy that halves the input
range in its original order. Unsorted points can produce overlapping bounds.

## 5. Intersect a ray with a 3D BVH

Select [examples/sah](examples/sah) in Hush. Send these tasks separately.

```text
/hushc build
/hushc run run [0,0,0,0,0,1,0,0,5,1.5]
```

Expect **`[3.5]`**. The ray starts at the origin and travels along positive
Z. It reaches the sphere centered at Z = 5 exactly 1.5 units before its center.

| Input positions | Meaning |
| --- | --- |
| 0–2 | Ray origin (x, y, z) |
| 3–5 | Direction (x, y, z) |
| Each subsequent group of four | Sphere center (x, y, z) and nonnegative radius |

The result is the nearest nonnegative parameter t on origin + t × direction.
It equals distance when the direction is normalized. A miss returns `[-1]`.
Each invocation builds a fresh hierarchy for one ray. Try two spheres
on the same ray with the farther sphere listed first.

```sh
compiler/examples/sah/build/program run '[0,0,0,0,0,1,0,0,10,1,0,0,3,0.5]'
```

The result is `[2.5]`. Set `HUSHC_TRACE=1` to inspect typed records and call
counts on stderr. Each record has a one-based allocation ID in print order.

The [score](examples/sah/09-Score.md) and [choose](examples/sah/10-Choose.md)
documents describe how to minimize the sum of each child's surface area
times its primitive count over centroid splits on all three axes. The
builder forces single-sphere leaves and separates one sphere when all centers
coincide. [Slab tests](examples/sah/14-Slabs.md) reject missed subtrees.
[Sphere tests](examples/sah/15-Sphere.md) resolve the actual intersections.

This example targets small scenes. It rescans candidates and allocates
temporary boxes while scoring. Those boxes share the fixed arena with the
tree, so the scene limit depends on the distribution of spheres. The example
uses 1e100 as the initial cost and far limit.

### Write a pointer project

Use “pointer” or “recursive structure” for integer projects and
“floating-point” for numeric projects. Put each record layout and function
in its own Markdown file. Name
the entry function `run`. Each request receives its own document, so name
the fields and functions it needs. Include a sample input array and a
single-number result array together on a line. Each build retains earlier
examples. Use `/hushc rebuild` to regenerate all definitions.

The model writes a small, typed C-like intermediate representation. Inspect
`.hush/manifest.json` for those definitions and `.hush/run.s` for the
ARM64 code emitted directly by hushc. The Rust wrapper parses input, owns
the arena and reports errors. The builder and traversal come from the model.
No external C compiler processes the model output.

- Define up to 32 named record types with up to 32 fields each. Fields
  can hold signed 64-bit integers, binary64 numbers or typed nullable
  pointers. Types may refer to one another in either declaration order.
- A floating-point definition switches the input array to binary64. Decimal
  and scientific notation work. Integers promote to floating point in mixed
  arithmetic. Division by zero and nonfinite inputs or results fail.
  The compiler supports square root, min, max and bounded while loops.
- Each invocation has a zeroed arena of 16,384 records. Addresses remain
  stable until the entire arena is released on exit. Pointer arithmetic,
  integer casts, manual frees and external calls are unavailable.
- Up to 32 functions can call one another with up to eight arguments.
  Execution stops at 128 active calls or 65,535 combined calls and loop checks. Invalid input
  indexes, null dereferences and arithmetic overflow return errors.
- The entry function reads the input array and returns one integer or double.
  A pointer project is separate from scalar, array and grid projects.

## Commands

| In the Hush panel | What it does |
| --- | --- |
| `/hushc build` | Generate, assemble, link and test. Publish to `build/NAME` only after success. |
| `/hushc run minimum 9 -3` | Build and run a scalar operation. |
| `/hushc run lows []` | Build and run an array operation on empty input. |
| `/hushc test` | Repeat the checked build, including tests for cached code. |
| `/hushc rebuild` | Regenerate with the current model and retain prior examples. |
| `/hushc emit` | Write assembly without compiling or running it. Also works on Linux. |

In a terminal, use `hushc inspect PROJECT` to view the latest manifest.
For offline projects, use `hushc run PROJECT -- OP ARGUMENTS` to rebuild
and run. For free-form projects, use Hush to rebuild or invoke the executable
directly.

## Limits and troubleshooting

- **Inputs** are two signed 64-bit integers or one array of 0–16,384 such
  integers. An array operation mutates its own input and preserves its length.
  Custom kernels and scalar functions can call multiple declared scalar
  helpers. The compiler resolves forward references and links transitive
  dependencies. Each scalar call tree permits 65,534 nested calls.
  Recursion is available in pointer projects only.
- **Loops** include inclusive prefix scans and adjacent pairs. Both preserve
  the first element. Custom loops can use checked `len`, `load`, `store`
  and `call` instructions. Each scalar or array function has a 256-line limit and a budget
  of 65,534 executed branches. Verification runs in a subprocess with a
  five-second timeout. Use trusted projects, as this provides no OS sandbox.
- **Compiler missing** means Hush could not launch `~/.cargo/bin/hushc`.
  Reinstall it or set `HUSHC_BIN` to an absolute path before starting Hush.
- **Unexpected files** can affect the result. Start with a dedicated folder
  of up to 64 UTF-8 Markdown files totaling 64 KiB. Hidden paths, symlinks,
  build, target, dist and node_modules are skipped.
- **Failed build** leaves the last executable in place. Check the task
  transcript for the failing input. Look in `.hush/` for the last published
  manifest, assembly, examples and history. Existing examples are retained by
  operation name. If behavior intentionally changes, back up and move
  `.hush` outside the project to reset expectations. Keep `.hush/` and
  `build/` out of version control.
- **Switching models** does not clear cached work. Use `/hushc rebuild`.
  Compiled objects are cached by assembly and toolchain in `~/.hushc-objects`.

## Developer tests

From the repository root, run the Rust and Hush gateway tests.

```sh
cargo test --locked --manifest-path compiler/Cargo.toml
cargo build --locked --manifest-path compiler/Cargo.toml
HUSHC_BIN="$PWD/compiler/target/debug/hushc" node --test tools/tests/hushc.test.js
```

For the **real model test**, install the Hush dependencies on an ARM64 Mac,
then run `bash tools/tests/hushc_live.sh`. This downloads checksum-pinned
llama.cpp and Qwen2.5-Coder 3B weights (about 2 GB), starts a local server on
port 18085 and runs fresh projects through Hush directly and through LiteLLM.
For the 3D project it compares ray hits with brute force, checks the bounds
and links of each node, enumerates candidate splits independently and checks
the traversal call counts. It also checks the executable architecture,
recursive record links and bounds,
subtree pruning, exact point counts, 49 scalar input pairs, 72 arrays,
cached runs and the spatial grid against a linear scan. The grid checks
include signed limits, growth, duplicates, resets and malformed streams. It uses no saved account and deletes the temporary projects
and model after the test.
