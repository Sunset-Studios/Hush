# Two interacting gases

Use stateful GPU compute with force kernels on a 1280 by 720 canvas.
Seed 1977. Start at 36 pixels per second with random directions.
Radius 1, cell 3, restitution 1. Reflect at walls.
Background "050918", left color "21C6E6", right color "FF7346".

Create two collections, light with 50000 particles of mass 1 and heavy
with 50000 particles with starting mass 3 and end_mass 4, varying linearly by index.

Apply these three force kernels:
- On light from heavy neighbors, attract by multiplying dx by 2 for
  horizontal force and dy by 2 for vertical force.
- On heavy from light neighbors, use the same attraction, multiplying
  dx by 2 and dy by 2.
- On all particles without neighbors, apply drag by multiplying vx by
  negative 0.05 and vy by negative 0.05.
