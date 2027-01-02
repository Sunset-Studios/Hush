## Discover

Convert a row of RGB pixels to grayscale. Input values are integers from
0 to 255. Walk the input in steps of three while a complete pixel remains.
For each pixel write one byte with the built-in byte function. Its value
is the integer quotient of (77 times red plus 150 times green plus 29
times blue plus 128) divided by 256. For pixel i, read red at index 3 times i, green at that index plus one,
and blue at that index plus two. Use a single loop over pixel indices
from zero up to but excluding the integer quotient of length divided by three.
Ignore any incomplete final pixel and return the number of bytes written.

## Examples

[] gives [0]
[20,30] gives [0]
[255,0,0,0,255,0,0,0,255] gives [3]
[0,0,0,255,255,255,12] gives [2]

## Probes

[255,0,0,0,255,0,0,0,255] at 0 gives 77
[255,0,0,0,255,0,0,0,255] at 1 gives 149
[255,0,0,0,255,0,0,0,255] at 2 gives 29
[0,0,0,255,255,255,12] at 1 gives 255
