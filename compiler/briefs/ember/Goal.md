# Ember

Ray trace a perspective image, one row at a time, from top to bottom.
There are 100 rows, each 160 pixels left to right. Write raw RGB bytes.
Return the pixel count.

## Details

At pixel (x,y) trace one ray, write its three RGB bytes and count one pixel.

For y at most 50 emit amber sky (255,180,90) and return 1 immediately,
before doing any division. Only for y greater than 50 trace the ray from
a camera at height input[0] toward the ground. The ground intersection
lies at X equal to the camera height times (x minus 80) divided by
(y minus 50), and Z equal to the camera height times 80 divided by
(y minus 50). The ground is a checkerboard. Its tile coordinates are
absolute X divided by 16 and Z divided by 16, using integer arithmetic.
An even sum means white (240,240,240), odd means indigo (40,30,90).

## Examples

[24] gives [16000]
