# Last light on the lagoon

A small CPU ray tracer. The pinhole camera looks along positive Z from
one unit above a reflecting lake. The image is a binary PPM file.

## Intersect a triangle

Write only the function hit returning a double. Its arguments are integer
i and doubles x, y, o. Use doubles for every local variable.
The triangle starts at data index i. Read ax, ay, az at offsets 0, 1, 2.
Set ex to data at i plus 3 minus ax, ey to data at i plus 4 minus ay,
ez to data at i plus 5 minus az. Set fx to data at i plus 6 minus ax,
fy to data at i plus 7 minus ay, fz to data at i plus 8 minus az.

For this ray the Möller–Trumbore calculation proceeds as follows.
Compute px as y times fz minus fy. Compute py as fx minus x times fz.
Compute pz as x times fy minus y times fx.
Compute det as ex times px plus ey times py plus ez times pz.
If det times det is less than 1e-16 return minus one.

Set tx to negative ax. Set ty to o minus ay. Set tz to negative az.
Let u be the sum of tx times px, ty times py and tz times pz, all divided by det.
If u is negative or exceeds one return -1.
Compute qx as ty times ez minus tz times ey.
Compute qy as tz times ex minus tx times ez.
Compute qz as tx times ey minus ty times ex.
Let v be the sum of x times qx, y times qy and qz, all divided by det.
If v is negative or u plus v exceeds one return -1.
Let double numerator be fx times qx plus fy times qy plus fz times qz.
Return numerator divided by det.

## Find the nearest surface

Write only the integer function nearest, with four double arguments x, y,
o and limit. Set integer best to minus one and integer i to zero.
While i is less than count, get double t from hit with i, x, y and o.
If t is positive and strictly less than limit then set best to i and
limit to t. Advance i by 12 every iteration. Return best after the loop.

## Mix a surface color with the lake

Write only the integer function rgb, taking doubles r, g, b and k.
Write the three channels separately using three calls to byte.
The first value is r times k plus 12 times the difference between 1 and k.
The second is g times k plus 52 times the difference between 1 and k.
The third is b times k plus 88 times the difference between 1 and k.
Return zero.

## Shade the sky and the setting sun

Write the full definition of a function named sky returning an integer. Its three arguments x, y and k are doubles.
Compute double a as x minus 0.18 and double b as y minus 0.19.
If the sum of their squares is less than 0.0081 return the result
of calling rgb with 255, 249, 185 and k.
Set double h to the minimum of 1.0 and the maximum of zero and twice y.
Set double r to 255 minus 192 times h squared.
Set double g to 175 minus 112 times h.
Set double z to 84 plus 65 times h.
Return the result of calling rgb with r, g, z and k.

## Follow the ray

Write only the integer function paint with double arguments x and y
and integer row. Start double k at one. Start double limit at 10000.
If y is negative set limit to negative one divided by y.
Set integer i to the result of calling nearest with x, y, zero and limit.
If i is negative and y is negative, reflect off the water as follows.
Negate y. Let integer m be row times 37 modulo 19. Set double wave to m minus 9. Add wave times 0.003 times y to x. Add wave times 0.002
times y to y. Set k to 0.72 minus 0.65 times y plus 0.012 times wave.
Set i to the result of calling nearest with x, y, negative two and 10000.
After the reflection block, if i is negative return sky called with x,
y and k. Otherwise return rgb called with data at i plus 9, data at i
plus 10, data at i plus 11, and k.

## Project pixel centers through a pinhole

Define a function named frame. Its return type is int. It has no parameters.
Start integer row at zero. While row is less than 240, start integer col
at zero. While col is less than 384, set double x to the difference
between col and 191.5 divided by 240.0. Set double y to the difference
between 119.5 and row divided by 240.0. Call paint with x, y and row.
Increment col after each pixel and row after each complete row.
Return 92160 after both loops.

## Write the image

Define the entry function named run with return type int and no parameters. Include the full function signature and body.
Output the P6 header by calling byte once for each of these decimal values,
in this exact order. 80, 54, 10, 51, 56, 52, 32, 50, 52, 48, 10, 50, 53, 53, 10.
Return the result of the function named frame with no arguments.
An empty input [] gives [92160].

## Data

The mesh below stores three world-space vertices and a flat sRGB material
per row. The mountains, boat and birds share one immutable vertex buffer.
The camera is at the origin. The water plane lies at Y = −1.

| Ax | Ay | Az | Bx | By | Bz | Cx | Cy | Cz | R | G | B |
|---|---|---|---|---|---|---|---|---|---|---|---|
| -50.4 | -1 | 48 | -28.2 | 16 | 48 | -20.758333 | -1 | 47 | 169 | 88 | 119 |
| -28.2 | 16 | 48 | -20.758333 | -1 | 47 | 0.4 | -1 | 48 | 237 | 132 | 111 |
| -22.733333 | -1 | 44 | -5.316667 | 8.25 | 44 | -2.15 | -1 | 43 | 187 | 96 | 118 |
| -5.316667 | 8.25 | 44 | -2.15 | -1 | 43 | 8.616667 | -1 | 44 | 251 | 153 | 119 |
| 7 | -1 | 42 | 23.8 | 11.55 | 42 | 21.866667 | -1 | 41 | 222 | 120 | 109 |
| 23.8 | 11.55 | 42 | 21.866667 | -1 | 41 | 43.575 | -1 | 42 | 151 | 82 | 121 |
| -17.420833 | -1 | 37 | -10.329167 | 8.479167 | 37 | -11.7 | -1 | 36 | 146 | 67 | 118 |
| -10.329167 | 8.479167 | 37 | -11.7 | -1 | 36 | 0.770833 | -1 | 37 | 231 | 121 | 103 |
| -26.216667 | -1 | 26 | -12.783333 | 10.616667 | 26 | -15.520833 | -1 | 25 | 83 | 60 | 112 |
| -12.783333 | 10.616667 | 26 | -15.520833 | -1 | 25 | -0.108333 | -1 | 26 | 185 | 86 | 101 |
| -12.685 | 10.535 | 25.8 | -8.385 | 6.665 | 25.8 | -11.18 | 7.8475 | 25.8 | 255 | 219 | 173 |
| -12.635833 | 10.494167 | 25.7 | -11.136667 | 7.817083 | 25.7 | -13.278333 | 8.3525 | 25.7 | 255 | 189 | 144 |
| -12.5375 | 10.4125 | 25.5 | -13.175 | 8.2875 | 25.5 | -15.5125 | 7.8625 | 25.5 | 157 | 115 | 151 |
| -12.291667 | 9.895833 | 25 | -13.229167 | 3.645833 | 25 | -8.958333 | -0.9375 | 25 | 121 | 54 | 103 |
| -12.7 | 3.5 | 24 | -11.6 | -0.9 | 24 | -8.6 | -0.9 | 24 | 112 | 60 | 112 |
| 5.920833 | -1 | 29 | 14.5 | 6.645833 | 29 | 17.5 | -1 | 28 | 193 | 101 | 113 |
| 14.5 | 6.645833 | 29 | 17.5 | -1 | 28 | 30.0875 | -1 | 29 | 87 | 57 | 105 |
| 6.804167 | -1 | 23 | 17.825 | 8.9125 | 23 | 14.941667 | -1 | 22 | 167 | 75 | 97 |
| 17.825 | 8.9125 | 23 | 14.941667 | -1 | 22 | 27.3125 | -1 | 23 | 71 | 48 | 90 |
| 17.05 | 8.525 | 22 | 15.675 | 6.508333 | 22 | 13.475 | 5.316667 | 22 | 255 | 194 | 131 |
| 16.275 | 8.1375 | 21 | 14.875 | 5.5125 | 21 | 14.9625 | 6.2125 | 21 | 232 | 154 | 120 |
| -4.2 | -1 | 21 | -1.1375 | 0.7 | 21 | -0.333333 | -1 | 20 | 138 | 74 | 106 |
| -1.1375 | 0.7 | 21 | -0.333333 | -1 | 20 | 2.975 | -1 | 21 | 163 | 84 | 110 |
| -0.416667 | -1 | 20 | 7.333333 | 1.833333 | 20 | 7.3625 | -1 | 19 | 154 | 71 | 105 |
| 7.333333 | 1.833333 | 20 | 7.3625 | -1 | 19 | 15.083333 | -1 | 20 | 91 | 57 | 102 |
| 1.691667 | -1 | 14 | 10.791667 | 2.916667 | 14 | 9.479167 | -1 | 13 | 84 | 51 | 92 |
| 10.791667 | 2.916667 | 14 | 9.479167 | -1 | 13 | 16.566667 | -1 | 14 | 53 | 41 | 81 |
| -19.55 | -1 | 17 | -11.6875 | 3.683333 | 17 | -11.933333 | -1 | 16 | 57 | 41 | 90 |
| -11.6875 | 3.683333 | 17 | -11.933333 | -1 | 16 | -1.275 | -1 | 17 | 89 | 53 | 94 |
| -12.1 | -1 | 11 | -8.433333 | 1.558333 | 11 | -6.833333 | -1 | 10 | 40 | 36 | 73 |
| -8.433333 | 1.558333 | 11 | -6.833333 | -1 | 10 | -2.795833 | -1 | 11 | 54 | 41 | 85 |
| 2.958333 | -1 | 10 | 7.041667 | 0.916667 | 10 | 7.275 | -1 | 9 | 53 | 38 | 74 |
| 7.041667 | 0.916667 | 10 | 7.275 | -1 | 9 | 11.041667 | -1 | 10 | 38 | 29 | 68 |
| -8.079167 | -1 | 7 | -6.008333 | 0.875 | 7 | -4.6 | -1 | 6 | 24 | 24 | 53 |
| -6.008333 | 0.875 | 7 | -4.6 | -1 | 6 | -2.975 | -1 | 7 | 25 | 35 | 66 |
| 2.525 | -1 | 6 | 5.225 | 0.45 | 6 | 4.041667 | -1 | 5 | 27 | 29 | 62 |
| 5.225 | 0.45 | 6 | 4.041667 | -1 | 5 | 7.5 | -1 | 6 | 25 | 27 | 57 |
| -6.4325 | 2.213333 | 8.3 | -6.86161 | 0.083 | 8.3 | -6.00339 | 0.083 | 8.3 | 25 | 32 | 64 |
| -6.4325 | 1.422067 | 8.3 | -6.86161 | -0.708267 | 8.3 | -6.00339 | -0.708267 | 8.3 | 25 | 32 | 64 |
| -5.774167 | 1.298333 | 8.2 | -6.077669 | -0.208417 | 8.2 | -5.470664 | -0.208417 | 8.2 | 25 | 32 | 64 |
| -5.774167 | 0.738683 | 8.2 | -6.077669 | -0.768067 | 8.2 | -5.470664 | -0.768067 | 8.2 | 25 | 32 | 64 |
| -5.29875 | 0.70875 | 8.1 | -5.512894 | -0.354375 | 8.1 | -5.084606 | -0.354375 | 8.1 | 25 | 32 | 64 |
| -5.29875 | 0.313875 | 8.1 | -5.512894 | -0.74925 | 8.1 | -5.084606 | -0.74925 | 8.1 | 25 | 32 | 64 |
| -4.766667 | 0.266667 | 8 | -4.935867 | -0.573333 | 8 | -4.597467 | -0.573333 | 8 | 25 | 32 | 64 |
| -4.766667 | -0.045333 | 8 | -4.935867 | -0.885333 | 8 | -4.597467 | -0.885333 | 8 | 25 | 32 | 64 |
| -4.235 | -0.1925 | 7.7 | -4.348094 | -0.753958 | 7.7 | -4.121906 | -0.753958 | 7.7 | 25 | 32 | 64 |
| -4.235 | -0.401042 | 7.7 | -4.348094 | -0.9625 | 7.7 | -4.121906 | -0.9625 | 7.7 | 25 | 32 | 64 |
| 4.9 | -0.033333 | 8 | 4.7731 | -0.663333 | 8 | 5.0269 | -0.663333 | 8 | 25 | 32 | 64 |
| 4.9 | -0.267333 | 8 | 4.7731 | -0.897333 | 8 | 5.0269 | -0.897333 | 8 | 25 | 32 | 64 |
| 5.4325 | 0.888333 | 8.2 | 5.186808 | -0.331417 | 8.2 | 5.678192 | -0.331417 | 8.2 | 25 | 32 | 64 |
| 5.4325 | 0.435283 | 8.2 | 5.186808 | -0.784467 | 8.2 | 5.678192 | -0.784467 | 8.2 | 25 | 32 | 64 |
| 5.982917 | 1.76375 | 8.3 | 5.62695 | -0.003458 | 8.3 | 6.338883 | -0.003458 | 8.3 | 25 | 32 | 64 |
| 5.982917 | 1.107358 | 8.3 | 5.62695 | -0.65985 | 8.3 | 6.338883 | -0.65985 | 8.3 | 25 | 32 | 64 |
| 6.69375 | 2.727083 | 8.5 | 6.204363 | 0.2975 | 8.5 | 7.183137 | 0.2975 | 8.5 | 25 | 32 | 64 |
| 6.69375 | 1.824667 | 8.5 | 6.204363 | -0.604917 | 8.5 | 7.183137 | -0.604917 | 8.5 | 25 | 32 | 64 |
| 4.211667 | -0.38 | 7.6 | 4.126832 | -0.801167 | 7.6 | 4.296502 | -0.801167 | 7.6 | 25 | 32 | 64 |
| 4.211667 | -0.536433 | 7.6 | 4.126832 | -0.9576 | 7.6 | 4.296502 | -0.9576 | 7.6 | 25 | 32 | 64 |
| -1.66 | -0.8 | 4.8 | -0.38 | -0.8 | 4.8 | -0.62 | -1 | 4.8 | 23 | 15 | 45 |
| -1.66 | -0.8 | 4.8 | -1.42 | -1 | 4.8 | -0.62 | -1 | 4.8 | 33 | 25 | 58 |
| -1.663458 | -0.741542 | 4.81 | -0.380792 | -0.801667 | 4.81 | -1.643417 | -0.821708 | 4.81 | 255 | 98 | 63 |
| -1.1 | 0.6 | 4.8 | -1.04 | -0.8 | 4.8 | -1.12 | -0.8 | 4.8 | 36 | 32 | 57 |
| -1.026375 | 0.5635 | 4.83 | -1.026375 | -0.68425 | 4.83 | -0.4025 | -0.68425 | 4.83 | 255 | 241 | 196 |
| -1.02425 | 0.562333 | 4.82 | -0.642667 | -0.682833 | 4.82 | -0.401667 | -0.682833 | 4.82 | 255 | 197 | 136 |
| -1.164625 | 0.282333 | 4.84 | -1.673833 | -0.705833 | 4.84 | -1.1495 | -0.685667 | 4.84 | 244 | 84 | 56 |
| -1.162219 | 0.28175 | 4.83 | -1.670375 | -0.704375 | 4.83 | -1.469125 | -0.704375 | 4.83 | 255 | 138 | 69 |
| -1.1 | 0.6 | 4.8 | -1.1 | 0.46 | 4.8 | -1.42 | 0.54 | 4.8 | 255 | 81 | 50 |
| -0.233333 | 2.5 | 8 | 0.033333 | 2.333333 | 8 | -0.066667 | 2.466667 | 8 | 52 | 35 | 63 |
| 0.033333 | 2.333333 | 8 | 0.3 | 2.5 | 8 | 0.133333 | 2.466667 | 8 | 52 | 35 | 63 |
| 0.413333 | 2.703333 | 8 | 0.6 | 2.586667 | 8 | 0.53 | 2.68 | 8 | 52 | 35 | 63 |
| 0.6 | 2.586667 | 8 | 0.786667 | 2.703333 | 8 | 0.67 | 2.68 | 8 | 52 | 35 | 63 |
| -0.393333 | 2.126667 | 8 | -0.233333 | 2.026667 | 8 | -0.293333 | 2.106667 | 8 | 52 | 35 | 63 |
| -0.233333 | 2.026667 | 8 | -0.073333 | 2.126667 | 8 | -0.173333 | 2.106667 | 8 | 52 | 35 | 63 |
| 2.62 | 1.755 | 8 | 2.766667 | 1.663333 | 8 | 2.711667 | 1.736667 | 8 | 52 | 35 | 63 |
| 2.766667 | 1.663333 | 8 | 2.913333 | 1.755 | 8 | 2.821667 | 1.736667 | 8 | 52 | 35 | 63 |
