# GPU-driven gravity

Simulate 100000 particles on a 1280 by 720 canvas with a sparse GPU compute graph.
Seed 1977, speed 36 pixels per second, radius 1, cell 3, restitution 1.
Reflect off walls. Background "050918", left "21C6E6", right "FF7346".

Histogram at depth 7, scan offsets and scatter into Morton order.
Build a sparse quadtree splitting when population exceeds 16.
Use mass as weight and sum mass as the scalar aggregate.
Traverse with softening 48. Accept when size squared is less than
distance squared times 0.36. Return unscaled gravity.

Use dynamic memory allocation for a job arena of capacity 100000.
Append a record with both force components when squared magnitude
is greater than zero. Use indirect dispatch over these jobs to
multiply both force components by 8 and store acceleration by owner index.
