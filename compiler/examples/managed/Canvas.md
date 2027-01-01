# Managed gravity

Use a sparse GPU compute graph for 100000 particles on a 1280 by 720 canvas.
Seed 1977, speed 36 pixels per second, radius 1, cell 3, restitution 1.
Reflect off walls. Background "050918", left "21C6E6", right "FF7346".

Histogram at depth 7, scan offsets and scatter into Morton order.
Split quadtree nodes when population exceeds 16. Weight and sum mass.
Traverse with softening 48 and gravity strength 8, accepting when size
squared is below distance squared times 0.36.

Use nested GPU records in two collections. For each driver store motion
with vx and vy. Compute gain by starting at one and halving while above
0.125, with a safety limit of six iterations.

Each history record has a source reference to the same owner's driver
and a nested state with forward (positive horizontal speed), rx and ry.
Average the previous rx and ry with the velocity each tick. Delete the
first history record after its age exceeds 120 and allow it to return.

Keep a persistent ring with initial degree one. Grow to two directed
links per history, previous and next with wraparound and weight 0.5 each.

Solve until the largest component change is at most 0.01, limit 8 rounds.
If the source is valid, update rx and ry from 0.875 times the referenced
motion plus its gain times the weighted neighbor sum for that component.
Otherwise set them to zero. Add 0.01 times the difference between
solved history and velocity to the gravity vector.

Use cyclic cross-collection references. Start the drivers GPU heap with
4096 physical slots and expand the buffers on demand to fit all particles. Give each
driver a returning reference to the same owner's history. For both solve
axes follow source, returning, source to fetch the driver's motion.
Use a reusable GPU function named blend with three float parameters,
returning 0.875 times the first plus the second times the third. Call
it with that motion component, the weighted neighbor sum and source gain.

Enable tracing garbage collection every 122 ticks. Use history as the
only root pool, follow all references and links, and compact live records.
