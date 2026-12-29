# Eclipse

Ray trace an orthographic image, one row at a time, from top to bottom.
There are 100 rows, each 160 pixels left to right. Write raw RGB bytes.
Return the pixel count.

## Discover

At pixel (x,y) trace one ray, write its three RGB bytes and count one pixel.

The silhouette is a filled circle. A pixel on or inside the circle is
white (255,255,255), otherwise black (0,0,0). The circle center is
(input[0],input[1]) and its radius is input[2]. All values are integers.

## Examples

[80,50,30] gives [16000]

## Probes

[80,50,30] at 24240 gives 255
[80,50,30] at 24330 gives 255
[80,50,30] at 24333 gives 0
[80,50,30] at 0 gives 0
[18,7,5] at 3414 gives 255
