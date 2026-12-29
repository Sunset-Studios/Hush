# hushc

Write the behavior you want in Markdown. Hush asks a model to design and
implement it. hushc checks the types, emits ARM64 assembly and runs your
examples before publishing a Mac executable.

![Tidepool, glass and polished metal spheres on sunlit clay](examples/tidepool/preview.png)

## Render Tidepool

On an Apple Silicon Mac with Rust 1.89+ and Xcode Command Line Tools, run
these commands from the repository root. The first render uses one sample
per pixel. The included `hushc.lock` contains saved model responses, so
you can try it offline.

```sh
cargo install --locked --path compiler --force
hushc build compiler/examples/tidepool
cd compiler/examples/tidepool/build
./program --out preview.ppm '[1]'
open preview.ppm
```

For the full 640 × 360 image at 96 samples per pixel, stay in that folder
and run the following. Pick a new filename each time.

```sh
./program --out tidepool.ppm '[]'
open tidepool.ppm
```

[Tidepool’s Markdown](examples/tidepool/Project.md) describes the camera,
materials and light transport. Eight workers share one BVH. Paths can bounce
12 times through glass, off rough metal and between diffuse surfaces.
Direct sun sampling adds shadows. Glass refracts camera rays but blocks
shadow rays, so the image omits sunlight focused through glass.

To change the scene, edit the sphere table under **Data** and rebuild.
To change the algorithm, open the project in Hush with a model connected
and send `/hushc rebuild`, then `/hushc export fresh.ppm`.

## Discover an algorithm

Create an empty folder with a single `Goal.md`. Describe the desired result
under **Discover** and add checks under **Examples**. For instance,

```md
## Discover

Return the squared Euclidean distance between the two integer points
(input[0], input[1]) and (input[2], input[3]).

## Examples

[0,0,3,4] gives [25]
[2,7,2,7] gives [0]
[-2,3,1,2] gives [10]
```

Select that folder in Hush and send `/hushc build`. Try another input with
`/hushc run run [1,2,4,6]`. The expected result is `[25]`.

The model proposes an algorithm before writing the function. Native checks
can trigger a revised proposal. Inspect `.hush/hushc.lock` for the approaches,
generated functions and repairs. Passing examples only establishes the cases
you tested. Add `## Probes` for byte output, for example `[] at 0 gives 255`.

For larger tasks, put an overview before **Discover** to enable recursive
planning. Describe one item in the first paragraph of **Discover**.

Use `/hushc emit` to inspect assembly on other hosts. This skips execution.
Only build trusted projects. Generated programs run locally without an OS sandbox.

## Try a new integrator

From the repo root, run the following with Node 22. Select the new folder
in Hush, choose a model and send `/hushc rebuild`, then `/hushc export test.ppm`.

```sh
node --input-type=module -e "import {prepare} from './tools/tests/hushc_live_transport.mjs'; await prepare('experiment')"
```

Edit `Goal.md` to change the look. Hush sends that brief and `Interface.md`
to the model. The local `library.json` supplies Tidepool’s geometry, camera,
random samples, output and behavioral checks. The model supplies the entire
radiance function. Up to five attempts are allowed. Inspect the render even
after the checks pass. They test ray behavior, not physical accuracy.
