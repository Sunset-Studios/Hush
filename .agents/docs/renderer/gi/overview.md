# RTGI: from visibility to diffuse lighting

For `renderer.gi.strategy=rtgi`, start in
`engine/src/renderer/global_illumination/rtgi.js`. Its graph produces indirect
**diffuse** light. Direct and specular outputs here are black placeholders.
The two hierarchies have different lifetimes: sparse probes reconstruct this
frame's samples; a persistent surface cache carries indirect light between frames.

1. **Allocate visible probes.** `add_probe_init` clears the sparse hierarchy.
   Depth, normal and motion drive C0 allocation, then three indirect passes
   allocate parents. Near intervals have finer spatial sampling; distant ones
   trade spatial detail for finer directional sampling.
2. **Trace checkerboard pixels.** `SurfaceCacheTraceBatch` in
   `radiance_caches/surface_cache.js` reuses a bounded ray buffer. Trace finds
   visibility, shade combines emission, direct lighting and cached irradiance,
   and feedback refreshes hit surfaces. At this point `frame.output` holds
   radiance and hit distance, not the final image.
3. **Propagate additional bounces.** `SurfaceRadianceCache.add_passes` prepares
   a rotating subset of live cells, traces from those surfaces and shades using
   earlier cache values. Feedback updates the mean and passes leases to secondary
   hits. This recurrence spreads light across frames without tracing a full path
   per pixel. Cache updates must not overwrite the pixel samples.
4. **Reconstruct lighting.** `add_deposit_merge_and_shade` splits each ray into
   distance intervals and deposits radiance and transmittance. Coarse-to-fine
   merging adds distant radiance only through visible directions. C0 bakes an
   irradiance atlas. Full-resolution shading reads that atlas and temporal
   history, reuses `frame.output` for diffuse GI, then stores history.

For leaks check hit distance, backfaces and transmittance before tuning history.
For stale indirect light distinguish persistent cache leases from screen-space
history rejection. See [SRCGI](../../SRCGI.md) sections 3 and 5 for pass names,
shader contracts and invariants. Run `node --test tools/tests/renderer_bindings.test.js`
for layout checks; these are not a visual validation.

<!-- hush-sources c94421928f3f60cc654f58a37061234b0fa3aa2226dd6f48bdc59fef825e31e3
assets/engine/shaders/gi/rtgi_shade.wgsl
assets/engine/shaders/gi/rtgi_trace.wgsl
assets/engine/shaders/gi/src_common.wgsl
assets/engine/shaders/gi/src_deposit.wgsl
assets/engine/shaders/gi/src_init_c0.wgsl
assets/engine/shaders/gi/src_init_parent.wgsl
assets/engine/shaders/gi/src_merge.wgsl
assets/engine/shaders/gi/src_merge_c0.wgsl
assets/engine/shaders/gi/src_shade.wgsl
assets/engine/shaders/gi/surface_cache_common.wgsl
assets/engine/shaders/gi/surface_cache_debug.wgsl
assets/engine/shaders/gi/surface_cache_feedback.wgsl
assets/engine/shaders/gi/surface_cache_lookup.wgsl
assets/engine/shaders/gi/surface_cache_prepare.wgsl
engine/src/renderer/global_illumination/radiance_caches/surface_cache.js
engine/src/renderer/global_illumination/rtgi.js
-->
