# Write your first program with hushc

**Describe what the program should do in Markdown. Show how you’ll know it works.**
hushc uses a model to turn your description into functions, compiles them to
native ARM64 or x86-64 code and runs your examples before accepting the build.
The executable runs without a model.

This tutorial builds a scoreboard, adds a test and changes a scoring rule.
You can do the first three steps offline after installation.

## 1. Run a program

On macOS or Linux, install Rust 1.89+ and a native C toolchain (Xcode Command
Line Tools on macOS). From the Hush repository root, run the following.
Only build trusted projects. Builds execute generated code on your machine.

```sh
cargo install --locked --path compiler
hushc init scores
hushc run scores '[8,5,2]'
```

The last line should be **`[15]`**. Try `hushc run scores '[7,-3]'` for `[4]`.
The quotes keep the shell from interpreting the brackets.

`init` creates a new folder with your specification and a saved model answer
(`hushc.lock`). The first run compiles that answer and checks it locally.
You can run the native program directly with `./scores/build/program run '[8,5,2]'`.

## 2. Read the specification

Open `scores/Project.md`. Here is the whole program.

```md
# Scoreboard

## Total score

Write the integer function run with no arguments.
The input is a list of integer scores. Return their sum.
The global integer length is the number of input scores.
Start the total and index at zero. While the index is less than length,
add the score at that index to the total and advance the index by one.

[] gives [0]
[8,5,2] gives [15]
[7,-3] gives [4]
```

| Part | How to write it |
| --- | --- |
| `# Scoreboard` | Give the project a title. Put instructions below a section heading. |
| `## Total score` | Use one unique heading per function or record. Keep it stable as you edit. |
| Purpose | Name the function, what it accepts and what it returns. The entry function is `run`. |
| Input | Describe the numbers in order, their units and what to do when values are missing. `run` reads `input` and its `length`. |
| Examples | Write one `[input] gives [output]` per line. Include a typical case, a boundary and a case that could catch a wrong interpretation. |

For this format, keep examples inside the section. Each section goes to the
model separately, so name any helpers it needs and describe their arguments.
Use `hushc help spec` to see both starter formats from your terminal.

## 3. Add a test the model won’t see

Create `scores/Checks.md` with the following contents. The first line tells
hushc to keep this file out of the model prompt.

```md
# Verification
## run
- [12,-2] -> [10]
```

```sh
hushc test scores
hushc verify scores
```

You should see **`Verified 4 cases`**. Use `test` to build your edits.
Use `verify` to recheck the last successful binary without rebuilding.
Try changing `[10]` to `[11]` and running `test` again. The build should fail.
Run `verify` to confirm the previous version still works, then restore `[10]`.

## 4. Change a rule with a model

Let penalties reduce a score, but never let the **final** score fall below zero.
In `Project.md`, add this line immediately after the loop description.

> Return the larger of the final total and zero. Use length for the loop, never count.

Here `length` is the number of input scores. `count` refers to a separate
table of fixed data, which this program doesn’t use.

Add a new example on its own line, `[-8,3] gives [0]`. Then save the rule
separately in `scores/Properties.md` so hushc can keep checking it across edits.

```md
# Properties
## run
- The result must be at least 0.
```

Choose one way to compile the new prose.

- **In Hush**, select the `scores` folder and a coding model. Send `/hushc build`,
  then `/hushc run run [-8,3]`. The second `run` names the entry function.
- **In a terminal**, start an OpenAI-compatible model server, install `curl`
  and replace `NAME` below with the model ID served by your endpoint.
  The default endpoint is `http://127.0.0.1:11434/v1`. Set `HUSHC_BASE_URL`
  to change it and `HUSHC_API_KEY` if required.

```sh
hushc run scores '[-8,3]' --model NAME
hushc verify scores
hushc inspect scores --graph
```

Expect `[0]`. Check that `[7,-3]` still gives `[4]`. If verification fails,
read the input and expected result in the error, clarify the rule and retry.
Use `hushc verify scores` to check the previous version. The graph shows saved
checks and which functions changed. Keep `.hush/` with the folder. Removing
a test from Markdown leaves its verified requirement in force. Properties
on `run` cover recorded inputs, so keep adding examples as you find edge cases.

## 5. Start your own program

**Want the model to choose the algorithm?** Run `hushc init points --goal`.
Edit `points/Goal.md` to describe the result and supply examples.

```md
## Discover

Return the squared distance between two points on a grid.
The four integers are x0, y0, x1 and y1, in that order.
Identical points have distance zero.

## Examples

[0,0,3,4] gives [25]
[2,7,2,7] gives [0]
[-2,3,1,2] gives [10]
```

Try `hushc run points '[1,2,4,6]' --model NAME` for `[25]`.
For a single file, save the same text as `Points.md` and use that path
instead of `points`. A single file has its own history and ignores siblings.

**Want to specify the pieces yourself?** Start with `hushc init my-app` and
replace the scoreboard before the first build. Keep the title in `Project.md`.
Additional files can start with their own `##` headings. Use a dedicated folder
because hushc reads Markdown recursively. Build the folder with your model.

## Where to go next

- [Learn how to split a problem into tested helpers](REFERENCE.md#test-an-algorithm-in-pieces)
- [Protect behavior, preserve exported bytes and rename operations](REFERENCE.md#protect-behavior-across-edits)
- [Inspect native assembly and optimization](REFERENCE.md#assembly-targets)
- [Render Tidepool](REFERENCE.md#render-tidepool) to explore floating point, recursive data structures, shared memory, parallel workers and file output.
