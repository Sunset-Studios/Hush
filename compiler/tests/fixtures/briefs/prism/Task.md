# Prism

Render a 240 by 144 raw RGB image in row order. A pinhole camera at
(0, 1.4, 0) looks along +Z with +Y up, focal length 150 pixels and
centered pixel samples. Show the colored matte spheres below against a
sky fading from pale gold at the horizon to deep blue overhead.

Light from the upper left with unit direction (-0.48, 0.8, -0.36).
Use Lambert shading with 20% ambient and cast hard shadows. The horizontal
ground at y=0 is cool slate with a 40% mirror reflection. Return the
pixel count. An optional first input number translates the camera along X.

## Examples

[] gives [34560]
[0.5] gives [34560]

## Data

| x | y | z | radius | red | green | blue |
|---|---|---|---|---|---|---|
| -2.2 | 1.15 | 6.3 | 1.15 | 245 | 73 | 52 |
| 0.15 | 0.72 | 4.8 | 0.72 | 37 | 186 | 169 |
| 2.15 | 1.52 | 7.6 | 1.52 | 245 | 174 | 44 |
| -0.25 | 1.8 | 10 | 1.8 | 97 | 94 | 213 |
