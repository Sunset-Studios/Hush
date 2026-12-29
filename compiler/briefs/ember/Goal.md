# Ember

Ray trace a perspective image, one row at a time, from top to bottom.
There are 100 rows, each 160 pixels left to right. Write raw RGB bytes.
Return the pixel count.

## Details

Integer pixel (x,y) from the top left sees a ray from (0,input[0],0) in
direction (x - 80, 50 - y, 80). Show amber sky (255,180,90) for y at or
above the horizon (y <= 50). Otherwise show a checker floor at Y zero.
Measure whole 16-unit tiles from the origin along absolute hit X and Z.
Even sums are white (240,240,240), odd sums indigo (40,30,90). Use integer
arithmetic, multiplying the camera height by each direction component
before dividing by (y - 50).

## Examples

[24] gives [16000]
