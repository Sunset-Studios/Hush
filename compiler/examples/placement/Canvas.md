# Cooling gas

Simulate 100000 equal mass disks with stateful GPU compute on a 1280 by 720 canvas.
Start on a uniform lattice with seed 1977 for random directions and speed 36
pixels per second. Use radius 1 pixel and a broad phase with 8 pixel square
cells. The compiler may subdivide cells for faster contact searches.
Disk collisions are inelastic with restitution 0.92. Reflect at all four walls.
Use background "050918", leftward color "21C6E6" and rightward color "FF7346".

## GPU candidates

Generate competing collision searches. Try grouping nearby cells to
limit simultaneous reads, then try a wider search that overlaps more
independent work.

## Spatial plans

Design a tiled spatial index for local collisions. Compare a fused grid
build and velocity update with separate kernels. Benchmark CPU and GPU
index construction and automatically choose a verified improvement.
