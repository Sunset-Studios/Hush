# Solstice

Trace a floating turquoise crystal between two sunlit pillars above a lake.
Use a surface area heuristic to build a triangle hierarchy once for the whole frame.
Keep ray and interval storage alive across all the pixels in that band.
The sky is a painted backdrop. The directional key light comes from the upper left.
The table stores triangle vertices, linear color in byte units, a flat unit normal
and an emission flag. A zero flag selects matte shading with hard shadows.
The lake mirrors the scene with a small ripple.

## Shared

tree

## Workers

4

## Box

Define only the Box structure. Its six floating-point fields in order are
lx, ly, lz, hx, hy and hz. These are the lower and upper corners in 3D.

## Node

Define only the Node structure. It has a pointer to Box named box, three
pointers to Node named left, right and next, and an integer named offset.
Keep that order. The next link is used during construction.

## Split

Define only the Split structure. In order it holds an integer axis,
floating-point cut and cost, then two Node pointers named low and high.

## Interval

Define only the Interval structure, with two floating-point fields named
near and far, in that order.

## Ray

Define only the Ray structure. Its first seven floating-point fields in order are x, y, z, u, v, w and limit. Next it has an integer field named index. The last field is a pointer to Interval named span.

## Lower

Write only the double function lower taking integer i. Return the minimum of the three values in data at i, i plus three and i plus six using nested calls.

## Upper

Write only the double function upper taking integer i. Return the maximum of the three values in data at i, i plus three and i plus six using nested calls.

## Leaf

Write just the function leaf taking integer i and returning a Node pointer.
Allocate a Box called b. Set b's lx, ly and lz to the result of calling
lower with argument i, i plus one and i plus two respectively.
Set hx, hy and hz on b in the same way using upper instead of lower.
Allocate a Node p. Set its box to b and its offset to i. Return p.

## Union

Write only merge, returning a Box pointer given two Box pointers a and b.
If a is NULL return b. Otherwise allocate a new Box c. For each of lx, ly
and lz, set the field on c to the minimum of the same fields on a and b.
For hx, hy and hz do the same using the maximum. Return c.

## Area

Write only the function area, returning a double given a Box pointer b.
Compute three double lengths x, y and z as hx minus lx, hy minus ly and
hz minus lz on b. Return twice the sum of x times y, x times z and y times z.

## Center

Write only the double function center with Node pointer p and integer axis.
Let Box pointer b be p's box. For axis zero return half the sum of b's
lx and hx. For axis one return half the sum of b's ly and hy.
Otherwise return half the sum of b's lz and hz.

## Score

Write just the integer function score with parameters Node pointer head,
integer axis, double cut and Split pointer best. Evaluate a surface area
heuristic candidate. Start Box pointers a and b at NULL, integers m and n
at zero. Start Node pointer p at head. While p is not NULL, if center
of p and axis is less than cut, replace a with the result of merge on a
and p's box, and increment m. Otherwise replace b with merge on b and
p's box, and increment n. Advance p to its next link on every iteration.
After the loop return zero if either count is zero. Compute double cost
as m times area of a plus n times area of b. If cost is strictly less
than best's cost, store cost, axis and cut in the corresponding fields
of best. Finally return zero.

## Choose

Write only choose. It takes a Node pointer head and returns a Split pointer.
Allocate a Split called s and initialize its cost to 1e100.
For integer axis starting at zero, while axis is less than three, scan
the linked list from head using a Node pointer p. While p is not NULL,
call score with head, axis, the result of center on p and axis, and s.
Then advance p to its next link. After each entire scan increment axis.
Return s.

## Partition

Write only the integer function partition with Node pointer p and Split
pointer s. While p is not NULL save its next pointer in a Node pointer q.
If center of p and s's axis is strictly less than s's cut, prepend p to
s's low list by setting p's next to s's low and then s's low to p.
Otherwise do the same for s's high list. Advance p to q every time.
Return zero after the loop.

## Build

Write only build, returning a Node pointer given Node pointer head.
If head is NULL or its next is NULL, return head immediately.
Get a Split pointer s by calling choose on head. If its cost is still
1e100, put head in s's low field, put head's next in s's high field and
clear head's next to NULL, in that order. Otherwise call partition on
head and s. Allocate a new Node p. Set its left and right pointers to
recursive builds of s's low and high lists respectively. Set p's box to
the result of merge on its left child's box and right child's box.
Return p.

## Extent

Define only the integer function extent with no parameters. Return the global integer count, which is the number of values in data.

## Tree

Write only the function tree returning a Node pointer with no parameters.
Set integer n to the result of calling the existing function named extent with no arguments.
Start Node pointer head at NULL. Start integer i at zero.
While i is less than n, set Node pointer p to the result of calling
leaf with i, set p's next to head, set head to p and add sixteen to i.
Finally return the result of calling build with head.

## Clip

Write only the integer function clip with Interval pointer t and four
doubles o, d, lo and hi. For a parallel ray, when d equals zero, return
whether o is between lo and hi inclusive. Otherwise calculate doubles
a and b by subtracting o from lo and hi respectively and dividing each
difference by d. Set t's near to the maximum of its previous near and
the smaller of a and b. Set t's far to the minimum of its previous far
and the larger of a and b. Return whether near is less than or equal to far.

## Slabs

Write only the integer function slabs, taking a Box pointer b and a Ray pointer r.
Let Interval pointer t be r's span. Set t's near to zero and t's far to r's limit.
Call clip with t, r's x, r's u, b's lx, b's hx. If the result is zero return zero.
Call clip with t, r's y, r's v, b's ly, b's hy. If the result is zero return zero.
Return the result of calling clip with t, r's z, r's w, b's lz, b's hz.

## Hit

Write only the double function hit taking integer i and Ray pointer r.
The read-only global array data contains doubles. Use doubles for all locals.
Read ax, ay, az at data indices i, i plus one, i plus two.
Set ex to data at i plus 3 minus ax, ey to data at i plus 4 minus ay,
ez to data at i plus 5 minus az. Set fx to data at i plus 6 minus ax,
fy to data at i plus 7 minus ay, fz to data at i plus 8 minus az.
For Möller–Trumbore intersection let px be r's v times fz minus r's w times fy.
Set py to r's w times fx minus r's u times fz. Set pz to r's u times fy minus r's v times fx.
Compute det as ex times px plus ey times py plus ez times pz.
If det times det is less than 1e-16 return minus one.
Set tx to r's x minus ax, ty to r's y minus ay and tz to r's z minus az.
Let alpha be tx times px plus ty times py plus tz times pz. Set u to alpha divided by det.
If u is negative or exceeds one return -1.
Compute qx as ty times ez minus tz times ey.
Compute qy as tz times ex minus tx times ez.
Compute qz as tx times ey minus ty times ex.
Let beta be r's u times qx plus r's v times qy plus r's w times qz. Set v to beta divided by det.
If v is negative or u plus v exceeds one return -1.
Let double numerator be fx times qx plus fy times qy plus fz times qz.
Return numerator divided by det.

## Trace

Write only the integer function trace taking a Node pointer p and a Ray pointer r.
Return zero if p is NULL. If calling slabs with p's box and r returns zero, return zero.
If p's left is NULL, get double t from hit with p's offset and r.
If t exceeds 0.00001 and is less than r's limit, set r's limit to t
and r's index to p's offset. Return zero for every leaf.
For an internal node return the sum of two recursive calls, trace on p's left and r plus trace on p's right and r. Always visit both children.

## Cast

Write only the integer function cast taking Node pointer root, Ray pointer r,
and six doubles x, y, z, u, v and w in that order.
Set r's x to x, r's y to y and r's z to z.
Set r's u to u, r's v to v and r's w to w.
Set r's index to negative one and its limit to 1000000.0.
Call the existing function trace with root and r.
After that call return the index field of r.

## Diffuse

Write only the double function diffuse taking integer i.
Read the unit surface normal as doubles x, y and z from data at
i plus 12, i plus 13 and i plus 14. Return the maximum of zero and
the expression negative 0.48 times x plus 0.64 times y minus 0.60 times z.

## Shade

Write only the integer function shade taking Node pointer root, Ray pointer r and double k.
The read-only global array data contains doubles. Set integer i to r's index.
Start double light at 1.0 for emissive materials.
If data at i plus fifteen equals zero, do all of the following for matte materials.
Let double x be r's x plus r's u times r's limit. Let double y be r's y plus
r's v times r's limit. Let double z be r's z plus r's w times r's limit.
Set light to 0.33. If calling cast with root, r, x, y, z, -0.48, 0.64, -0.6
returns a negative value, add 0.67 times the result of calling diffuse with i to light.
After the matte case return the result of calling rgb with four arguments.
They are light times data at i plus 9, light times data at i plus 10,
light times data at i plus 11 and k.

## Rgb

Write only the integer function rgb, taking doubles r, g, b and k.
Write the three channels separately using three calls to byte.
The first value is r times k plus 12 times the difference between 1 and k.
The second is g times k plus 52 times the difference between 1 and k.
The third is b times k plus 88 times the difference between 1 and k.
Return zero.

## Sky

Write the full definition of a function named sky returning an integer. Its three arguments x, y and k are doubles.
Compute double a as x minus 0.18 and double b as y minus 0.19.
If the sum of their squares is less than 0.0081 return the result
of calling rgb with 255, 249, 185 and k.
Set double h to the minimum of 1.0 and the maximum of zero and twice y.
Set double r to 255 minus 192 times h squared.
Set double g to 175 minus 112 times h.
Set double z to 84 plus 65 times h.
Return the result of calling rgb with r, g, z and k.

## Paint

Write only the integer function paint taking Node pointer root, Ray pointer r,
doubles x and y and integer row.
Let integer i be the result of calling cast with root, r, 0, 0, 0, x, y, 1.
If i is nonnegative return the result of calling shade with root, r and 1.0.
If y is nonnegative return the result of calling sky with x, y and 1.0.
Assign y the value zero minus y before computing the lake reflection. Let integer m be row times 37 modulo 19.
Set double wave to m minus 9. Add wave times 0.003 times y to x.
Add wave times 0.002 times y to y.
Set double k to 0.72 minus 0.65 times y plus 0.012 times wave.
Set i to the result of calling cast with root, r, 0, -2, 0, x, y, 1.
If i is negative return the result of calling sky with x, y and k.
Return the result of calling shade with root, r and k.

## Camera

Write only camera. It takes no parameters and returns a Ray pointer.
Allocate a Ray called r. Set r's span pointer to the result of alloc
with type Interval. Return r. All other fields are already zero.

## Frame

Define the function named frame returning int. It takes three arguments in
order, Node pointer root, integer row and integer end.
Set Ray pointer r to the result of calling camera with no arguments.
Start integer pixels at zero. While row is less than end, start integer col at zero.
While col is less than 384, set double x to the difference between col and 191.5
divided by 240.0. Set double y to the difference between 119.5 and row divided by 240.0.
Call paint with root, r, x, y and row. Increment col and pixels after each pixel.
Increment row after each complete row. Return pixels after both loops.
Only output the definition of frame.

## Run

Define the entry function named run with return type int and no parameters. Include the full function signature and body.
Only when the global integer worker equals zero, output the P6 header by calling byte once for each of these decimal values,
in this exact order. 80, 54, 10, 51, 56, 52, 32, 50, 52, 48, 10, 50, 53, 53, 10.
After that block, compute integer start as worker times 240 divided by the global integer lanes. Set integer end to (worker plus one) times 240 divided by lanes. Return the result of calling frame with three arguments, the result of tree with no arguments, start and end.
The combined result for empty input [] gives [92160].

## Data

| ax | ay | az | bx | by | bz | cx | cy | cz | red | green | blue | nx | ny | nz | emissive |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| -18 | 6 | 19 | -1 | 0.4 | 19 | -1 | -1 | 19 | 187 | 103 | 115 | -0.0 | 0.0 | -1.0 | 1 |
| -18 | 6 | 19 | -1 | -1 | 19 | -18 | -1 | 19 | 187 | 103 | 115 | 0.0 | 0.0 | -1.0 | 1 |
| -1 | 0.4 | 19 | 17 | 6 | 19 | 17 | -1 | 19 | 187 | 103 | 115 | 0.0 | 0.0 | -1.0 | 1 |
| -1 | 0.4 | 19 | 17 | -1 | 19 | -1 | -1 | 19 | 187 | 103 | 115 | 0.0 | 0.0 | -1.0 | 1 |
| -12 | 4.8 | 13 | -1 | -0.6 | 13 | -1 | -1 | 13 | 86 | 66 | 115 | 0.0 | 0.0 | -1.0 | 1 |
| -12 | 4.8 | 13 | -1 | -1 | 13 | -12 | -1 | 13 | 86 | 66 | 115 | 0.0 | 0.0 | -1.0 | 1 |
| -1 | -0.6 | 13 | 3 | 0.56 | 13 | 3 | -1 | 13 | 86 | 66 | 115 | 0.0 | 0.0 | -1.0 | 1 |
| -1 | -0.6 | 13 | 3 | -1 | 13 | -1 | -1 | 13 | 86 | 66 | 115 | 0.0 | 0.0 | -1.0 | 1 |
| 3 | 0.56 | 13 | 12 | 4 | 13 | 12 | -1 | 13 | 86 | 66 | 115 | 0.0 | 0.0 | -1.0 | 1 |
| 3 | 0.56 | 13 | 12 | -1 | 13 | 3 | -1 | 13 | 86 | 66 | 115 | 0.0 | 0.0 | -1.0 | 1 |
| -2.03 | -1 | 3.46 | -2.03 | -0.56 | 3.46 | 2.02 | -0.56 | 3.46 | 197 | 144 | 145 | 0.0 | 0.0 | -1.0 | 0 |
| -2.03 | -1 | 3.46 | 2.02 | -0.56 | 3.46 | 2.02 | -1 | 3.46 | 197 | 144 | 145 | 0.0 | 0.0 | -1.0 | 0 |
| -2.03 | -0.56 | 3.46 | -2.03 | -0.56 | 6.03 | 2.02 | -0.56 | 6.03 | 197 | 144 | 145 | 0.0 | 1.0 | 0.0 | 0 |
| -2.03 | -0.56 | 3.46 | 2.02 | -0.56 | 6.03 | 2.02 | -0.56 | 3.46 | 197 | 144 | 145 | 0.0 | 1.0 | 0.0 | 0 |
| -1.22 | -1 | 3.01 | -1.22 | -0.74 | 3.01 | 1.03 | -0.74 | 3.01 | 221 | 163 | 137 | 0.0 | 0.0 | -1.0 | 0 |
| -1.22 | -1 | 3.01 | 1.03 | -0.74 | 3.01 | 1.03 | -1 | 3.01 | 221 | 163 | 137 | 0.0 | 0.0 | -1.0 | 0 |
| -1.22 | -0.74 | 3.01 | -1.22 | -0.74 | 3.46 | 1.03 | -0.74 | 3.46 | 221 | 163 | 137 | 0.0 | 1.0 | 0.0 | 0 |
| -1.22 | -0.74 | 3.01 | 1.03 | -0.74 | 3.46 | 1.03 | -0.74 | 3.01 | 221 | 163 | 137 | 0.0 | 1.0 | 0.0 | 0 |
| -0.85 | -1 | 2.64 | -0.85 | -0.887 | 2.64 | 0.67 | -0.887 | 2.64 | 238 | 181 | 142 | 0.0 | 0.0 | -1.0 | 0 |
| -0.85 | -1 | 2.64 | 0.67 | -0.887 | 2.64 | 0.67 | -1 | 2.64 | 238 | 181 | 142 | 0.0 | 0.0 | -1.0 | 0 |
| -0.85 | -0.887 | 2.64 | -0.85 | -0.887 | 3.01 | 0.67 | -0.887 | 3.01 | 238 | 181 | 142 | 0.0 | 1.0 | 0.0 | 0 |
| -0.85 | -0.887 | 2.64 | 0.67 | -0.887 | 3.01 | 0.67 | -0.887 | 2.64 | 238 | 181 | 142 | 0.0 | 1.0 | 0.0 | 0 |
| -1.94 | -0.56 | 4.32 | -1.94 | 1.84 | 4.32 | -1.47 | 1.84 | 4.32 | 238 | 136 | 92 | 0.0 | 0.0 | -1.0 | 0 |
| -1.94 | -0.56 | 4.32 | -1.47 | 1.84 | 4.32 | -1.47 | -0.56 | 4.32 | 238 | 136 | 92 | 0.0 | 0.0 | -1.0 | 0 |
| -1.94 | 1.84 | 4.32 | -1.94 | 1.84 | 4.95 | -1.47 | 1.84 | 4.95 | 238 | 136 | 92 | 0.0 | 1.0 | 0.0 | 0 |
| -1.94 | 1.84 | 4.32 | -1.47 | 1.84 | 4.95 | -1.47 | 1.84 | 4.32 | 238 | 136 | 92 | 0.0 | 1.0 | 0.0 | 0 |
| -1.47 | -0.56 | 4.32 | -1.47 | 1.84 | 4.32 | -1.47 | 1.84 | 4.95 | 238 | 136 | 92 | 1.0 | 0.0 | 0.0 | 0 |
| -1.47 | -0.56 | 4.32 | -1.47 | 1.84 | 4.95 | -1.47 | -0.56 | 4.95 | 238 | 136 | 92 | 1.0 | 0.0 | 0.0 | 0 |
| 1.35 | -0.56 | 4.32 | 1.35 | 1.84 | 4.32 | 1.82 | 1.84 | 4.32 | 238 | 136 | 92 | 0.0 | 0.0 | -1.0 | 0 |
| 1.35 | -0.56 | 4.32 | 1.82 | 1.84 | 4.32 | 1.82 | -0.56 | 4.32 | 238 | 136 | 92 | 0.0 | 0.0 | -1.0 | 0 |
| 1.35 | 1.84 | 4.32 | 1.35 | 1.84 | 4.95 | 1.82 | 1.84 | 4.95 | 238 | 136 | 92 | 0.0 | 1.0 | 0.0 | 0 |
| 1.35 | 1.84 | 4.32 | 1.82 | 1.84 | 4.95 | 1.82 | 1.84 | 4.32 | 238 | 136 | 92 | 0.0 | 1.0 | 0.0 | 0 |
| 1.35 | -0.56 | 4.32 | 1.35 | -0.56 | 4.95 | 1.35 | 1.84 | 4.95 | 238 | 136 | 92 | -1.0 | 0.0 | 0.0 | 0 |
| 1.35 | -0.56 | 4.32 | 1.35 | 1.84 | 4.95 | 1.35 | 1.84 | 4.32 | 238 | 136 | 92 | -1.0 | 0.0 | 0.0 | 0 |
| -1.595 | -0.52 | 4.319 | -1.595 | 1.81 | 4.319 | -1.55 | 1.81 | 4.319 | 255 | 235 | 163 | 0.0 | 0.0 | -1.0 | 1 |
| -1.595 | -0.52 | 4.319 | -1.55 | 1.81 | 4.319 | -1.55 | -0.52 | 4.319 | 255 | 235 | 163 | 0.0 | 0.0 | -1.0 | 1 |
| 1.42 | -0.52 | 4.319 | 1.42 | 1.81 | 4.319 | 1.465 | 1.81 | 4.319 | 255 | 235 | 163 | 0.0 | 0.0 | -1.0 | 1 |
| 1.42 | -0.52 | 4.319 | 1.465 | 1.81 | 4.319 | 1.465 | -0.52 | 4.319 | 255 | 235 | 163 | 0.0 | 0.0 | -1.0 | 1 |
| 0.50901384 | 0.32 | 4.56750681 | -0.17 | 1.29 | 4.35 | -0.38750681 | 0.32 | 5.02901384 | 77 | 224 | 209 | 0.40611237 | 0.46118505 | 0.78891133 | 0 |
| 0.50901384 | 0.32 | 4.56750681 | -0.38750681 | 0.32 | 5.02901384 | -0.17 | -0.416 | 4.35 | 74 | 161 | 213 | 0.37759625 | -0.56513291 | 0.7335161 | 0 |
| -0.38750681 | 0.32 | 5.02901384 | -0.17 | 1.29 | 4.35 | -0.84901384 | 0.32 | 4.13249319 | 77 | 224 | 209 | -0.78891133 | 0.46118505 | 0.40611237 | 0 |
| -0.38750681 | 0.32 | 5.02901384 | -0.84901384 | 0.32 | 4.13249319 | -0.17 | -0.416 | 4.35 | 74 | 161 | 213 | -0.7335161 | -0.56513291 | 0.37759625 | 0 |
| -0.84901384 | 0.32 | 4.13249319 | -0.17 | 1.29 | 4.35 | 0.04750681 | 0.32 | 3.67098616 | 77 | 224 | 209 | -0.40611237 | 0.46118505 | -0.78891133 | 0 |
| -0.84901384 | 0.32 | 4.13249319 | 0.04750681 | 0.32 | 3.67098616 | -0.17 | -0.416 | 4.35 | 74 | 161 | 213 | -0.37759625 | -0.56513291 | -0.7335161 | 0 |
| 0.04750681 | 0.32 | 3.67098616 | -0.17 | 1.29 | 4.35 | 0.50901384 | 0.32 | 4.56750681 | 77 | 224 | 209 | 0.78891133 | 0.46118505 | -0.40611237 | 0 |
| 0.04750681 | 0.32 | 3.67098616 | 0.50901384 | 0.32 | 4.56750681 | -0.17 | -0.416 | 4.35 | 74 | 161 | 213 | 0.7335161 | -0.56513291 | -0.37759625 | 0 |
