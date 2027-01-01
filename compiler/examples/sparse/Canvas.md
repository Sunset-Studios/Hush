# Sparse gravity

Use a sparse GPU compute graph for 100000 particles at 1280 by 720.
Seed 1977, speed 36 pixels per second, radius 1, cell 3, restitution 1.
Reflect off walls. Background "050918", left "21C6E6", right "FF7346".

Histogram at depth 7, scan offsets and scatter into Morton order.
Build a sparse quadtree. Split when population exceeds 16.
Use mass as weight and sum mass as the scalar aggregate.
Traverse the tree, accepting when size squared is less than distance
squared times 0.36. Use softening 48 and multiply both components
of gravity by 8.
