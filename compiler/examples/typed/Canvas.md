# Mutable graph gravity

Use a sparse GPU compute graph for 100000 particles on a 1280 by 720 canvas.
Seed 1977, speed 36 pixels per second, radius 1, cell 3, restitution 1.
Reflect off walls. Background "050918", left "21C6E6", right "FF7346".

Histogram at depth 7, scan offsets and scatter into Morton order.
Split quadtree nodes when population exceeds 16. Weight and sum mass.
Traverse with softening 48 and gravity strength 8, accepting when size
squared is below distance squared times 0.36.

Use typed GPU records for persistent velocity history. Allocate for all
particles. Delete particle zero's record when its age exceeds 120 ticks,
allowing it to return next tick. Store forward as a boolean for positive
horizontal velocity, owner as the unsigned particle ID and rx and ry
as floats averaging their previous values with the corresponding velocity.

Keep a persistent mutable graph with two links per particle, to its previous
and next neighbors in a wrapping ring. Each link has weight 0.5.
Reinsert missing links when both endpoints are live.

Solve until no component changes by more than 0.01, with a limit of 8 rounds.
For each component use 0.875 times the particle velocity plus 0.125 times
the weighted neighbor sum of that history component. Add 0.01 times the
difference between solved history and velocity to the gravity vector.
