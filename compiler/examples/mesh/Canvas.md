# Gravitating gas

Use a stateful GPU compute graph to simulate 100000 particles on a
1280 by 720 canvas. Use seed 1977, speed 36 pixels per second, radius 1,
local cell 3 and restitution 1. Reflect off the walls. Background "050918",
left color "21C6E6", right color "FF7346".

Use a mesh spacing of 32 pixels. Build these passes in order.
- Deposit all particle masses into density.
- Solve long-range gravity from density into field with strength 8 and softening 48.
- Sample field at each particle into pull.
- In a kernel called reversed, calculate last as 99999 minus index.
  Read ax and ay from pull at the current index. Store at address last, values ax and ay.
- In a kernel called acceleration, calculate last as 99999 minus index.
  Read ax and ay from reversed at address last. Store at the current index, values ax and ay.
