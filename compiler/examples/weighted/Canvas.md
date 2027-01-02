# Cooling gas with variable masses

Use a stateful GPU compute graph with force kernels on a 1280 by 720 canvas.
Use seed 1977, speed 36 pixels per second, radius 1, cell 8 and restitution 0.92.
Reflect at walls. Background "050918", left "21C6E6", right "FF7346".

Create two collections. Light has 50000 disks of mass 1. Heavy has 50000
disks with starting mass 2 and end_mass 3. Interpolate between these two numbers by index.
Apply one drag force kernel on all particles. Multiply vx and vy by -0.0625.

Run these two graph passes in order.
- In a kernel called lift, multiply mass by 2 into u. Store u and 0 at index.
- In a kernel called acceleration, load ax and ay from lift at index.
  Multiply ax by 0.00390625 into q and store q and ay at index.
