# Persistent graph gravity

Use a sparse GPU compute graph for 100000 particles on a 1280 by 720 canvas.
Seed 1977, speed 36 pixels per second, radius 1, cell 3, restitution 1.
Reflect off walls. Background "050918", left "21C6E6", right "FF7346".

Histogram at depth 7, scan offsets and scatter into Morton order.
Split quadtree nodes when population exceeds 16. Weight and sum mass.
Traverse with softening 48 and gravity strength 8, accepting when size
squared is below distance squared times 0.36.

Keep a persistent GPU heap for velocity history. At each tick average
each previous history vector with its particle's velocity. Connect each
particle to the previous and next particle by index in a wrapping ring,
two edges of weight 0.5 each. Reserve 200000 edges.

Seed a device queue with every particle. Iterate for 3 rounds, averaging
each history with the weighted sum of its neighbors and enqueuing neighbors
for the next round. For acceleration add 0.01 times the difference between
the final history and current velocity to the gravity vector.
