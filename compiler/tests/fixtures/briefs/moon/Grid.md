# Moon

Trace orthographic rays from above along negative Z through integer pixel
coordinates into a sphere centered on the XY plane. The three input numbers
are center X, center Y and radius. At each pixel the squared height of
the front intersection is the squared radius minus the squared distance
from the pixel to the center. If the squared height is negative return
zero. Otherwise return the square root of the squared height divided by
the radius.

Output a 128 by 128 grayscale grid of raw bytes in row order. Multiply
brightness by 255. Return the pixel count.

## Examples

[64,64,50] gives [16384]

## Probes

[64,64,50] at 8256 gives 255
[64,64,50] at 8286 gives 204
[64,64,50] at 0 gives 0
