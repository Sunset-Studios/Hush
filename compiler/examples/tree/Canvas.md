# Hierarchical gravity

Use a hierarchical GPU compute graph to simulate 100000 particles on a
1280 by 720 canvas. Seed 1977, speed 36 pixels per second, radius 1,
local cell 3, restitution 1. Reflect off the walls. Use background "050918",
left color "21C6E6", right color "FF7346".

Build a spatial histogram at depth 7. Use an exclusive parallel prefix
scan to compute offsets and scatter the particles into Morton order.
Reduce masses and centers of mass up the quadtree. Apply adaptive
Barnes-Hut gravity with opening angle theta 0.6, strength 8 and softening 48.
