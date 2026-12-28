# Tidepool

An early morning study of light through glass, with polished metals and painted
clay. Focus a thin-lens camera on the large central sphere. Trace independent
paths into a gradient sky and sample the sun directly on diffuse surfaces.
All coordinates and colors are linear. Each nine-number row gives a sphere
center, radius, RGB, material and parameter. Material zero is Lambertian,
one uses GGX with the supplied roughness, and two is a dielectric with
the supplied index of refraction. The first sphere forms the ground.

## Shared

tree

## Workers

8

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

Define the Ray structure. Its doubles x, y, z hold the origin and u, v, w the unit direction.
Then come a double limit, integer index and Interval pointer span for the nearest hit.

## Film

Define a Film structure. Store accumulated linear radiance in doubles red, green, blue,
path throughput in doubles a, b, c, a random unit vector in doubles x, y, z,
then integers seed and direct. Finish with two Ray pointers ray and shadow.

## Leaf

Define leaf taking integer i, returning a Node pointer. Read four doubles x, y, z
and radius from data starting at i. Allocate a Box whose low and high corners
are the center minus and plus the radius on each axis. Allocate a Node,
assign its box and set its offset to i. Return the node.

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
leaf with i, set p's next to head, set head to p and add nine to i.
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

## Sphere

Define hit returning a double, taking integer i and Ray pointer r.
Use the vector from sphere center at data indices i through i plus two
to the ray origin. Let b be its dot product with the ray direction,
c its squared length minus the squared radius from data at i plus three.
Return minus one if b squared minus c is negative. Otherwise use its
square root as the half chord. Return negative b minus the half chord
when above 0.00001. Otherwise return negative b plus the half chord,
so rays inside glass find the exit surface.

## Trace

Write only the integer function trace taking a Node pointer p and a Ray pointer r.
Return zero if p is NULL. If calling slabs with p's box and r returns zero, return zero.
If p's left is NULL, get double t from hit with p's offset and r.
If t exceeds 0.00001 and is less than r's limit, set r's limit to t
and r's index to p's offset. Return zero for every leaf.
For an internal node return the sum of two recursive calls, trace on p's left and r plus trace on p's right and r. Always visit both children.

## Camera

Write only camera. It takes no parameters and returns a Ray pointer.
Allocate a Ray called r. Set r's span pointer to the result of alloc
with type Interval. Return r. All other fields are already zero.

## Random

Define the double function draw taking a Film pointer f. Update its seed using
the Park–Miller recurrence with multiplier 48271 and modulus 2147483647.
Divide the updated integer by 2147483647.0 for a uniform variate.

## Direction

Define integer direction with Film pointer f. Use draw on f three times
to choose independent doubles in the range minus one to one. Resample
all three until their squared length is between 1e-10 and one.
Normalize and store this random direction in f's x, y and z. Return zero.

## Aim

Define integer aim, taking Ray pointer r and three doubles x, y, z.
Normalize the vector and write the result to r's u, v, w. Return zero.

## Gather

Define integer gather with Film pointer f and three doubles r, g, b.
Accumulate their products with path weights a, b, c respectively into
red, green and blue on f. Return zero.

## Daylight

Define integer daylight taking Film pointer f. Use the current ray's vertical
direction clamped to zero from below. Take its square root as the blend from
pale horizon (1.01, 1.13, 1.34) to blue zenith (0.05, 0.24, 0.73).
Unless the last bounce sampled direct light, first gather a solar highlight.
Use the squared distance from the direction to (-0.48, 0.72, -0.5).
Multiply (9, 7, 5) by the maximum of zero and one minus 32 times that distance.
Return gather on f and the three mixed radiances.

## Glass

Define integer glass with Film pointer f, doubles x, y, z for the oriented
normal, cosine c and relative index eta. Compute the squared transmitted
cosine as one minus eta squared times one minus c squared.
Use Schlick reflectance with base ((1-eta)/(1+eta)) squared and the
fifth power of (1-c). For total internal reflection or a draw below
reflectance, reflect the incident direction. Otherwise refract with
Snell's law. Call aim on the current ray with the new vector. Return one.

## Mask

Define double mask with doubles c and a for a positive cosine and GGX alpha.
Return the Smith single-direction visibility term, twice c divided by
the sum of c and the square root of a squared plus (one minus a squared) times c squared.

## Polished metal

Define integer metal taking Film pointer f, integer i and doubles x, y, z, c
for the normal and incident cosine. Sample an isotropic GGX half vector.
Use squared roughness from data at i plus eight as alpha, a uniform random
direction projected into the tangent plane for azimuth and the inverse
CDF slope alpha times square root of u divided by (one minus u) for a fresh draw u.
Normalize the sum of the normal and that tangent times slope. Reject
degenerate, backfacing or below-horizon samples by returning zero.
Reflect f's ray about the half vector. Multiply each weight by the
Schlick Fresnel term with base reflectivity at i plus four through six,
times both Smith mask terms times view dot half divided by incident cosine
times normal dot half. Return one.

## Clay

Define integer clay with a Node pointer root, Film pointer f and three
doubles x, y, z for the surface normal. The diffuse weights already include
albedo. Copy the ray origin to f's shadow ray. Jitter the light direction
(-0.48, 0.72, -0.5) by 0.085 times a random unit vector from direction on f,
then use aim to normalize it. For positive cosine, trace that shadow ray
with index minus one and limit one million. If unblocked, gather warm
sunlight (1.65, 1.32, 0.96) scaled by cosine. Sample a cosine-weighted
Lambertian bounce by adding a fresh random unit direction to the normal.
Use aim to set the ray direction, returning zero for a degenerate sum
and one otherwise.

## Scatter

Define integer scatter on Node pointer root and Film pointer f. Use the
current ray r with sphere offset i equal to r's index. Set direct to one for clay, zero otherwise. Move its origin
to the hit point. Subtract the center and divide by radius for the normal.
Let c be minus normal dot direction. When exiting, negate c and the normal,
using the material index of refraction as eta. On entry use its reciprocal
for glass. Clamp c to at most one. Offset seven stores material kind.
For metal (one), return metal on f, i, normal and c. Otherwise multiply
throughput by the RGB values at offsets four through six. For glass (two)
return glass on f, normal, c and eta. Otherwise return clay on root, f and normal.

## Path

Define integer path taking Node pointer root and Film pointer f. Reset
the three throughput weights to one and the direct flag to zero. Allow twelve bounces. On each,
set the current ray index to minus one and limit to one million and
call trace on root and that ray. On a miss return daylight on f.
Otherwise call scatter on root and f and stop if it returns zero.
Return zero at termination.

## Develop

Define integer develop on a double sum and integer samples. Scale the
average radiance by 0.64. Map the result x using the ACES fit
x times (2.51 x plus 0.03) divided by (x times (2.43 x plus 0.59) plus 0.14).
Clamp to one, take the square root and return byte of 255.999 times this value.

## Pixel

Define integer pixel taking Node pointer root, Film pointer f, integer col,
integer row and integer samples. Clear accumulated RGB and initialize seed
to one plus (row times 640 plus col) times 7919. For each sample use draw
on f for uniform subpixel positions. The view slopes are (col plus jitter
minus 320) divided by 494 and (180 minus row minus jitter) divided by
494 less 0.147. Sample a uniform disk by rejecting pairs outside the unit
circle from the square centered at zero with side two. Scale disk offsets
by 0.068. Set the ray origin to the disk translated up 1.68 at depth zero.
Use aim toward the focal plane at depth 6.2, subtracting the two lens
offsets from the scaled slopes. Call path on root and f. After all samples
develop red, green, blue in order using the sample count. Return zero.

## Frame

Define integer frame taking Node pointer root, integer row and integer end.
Allocate a Film. Initialize its ray and shadow with separate camera calls.
Use 96 samples per pixel for an empty input, or one for a nonempty input.
Until row reaches end, visit columns zero through 639, calling pixel on
root, the film, column, row and samples. Return the number of pixels written.

## Run

Define the integer entry function run without parameters. Worker zero
writes a P6 header with byte values 80, 54, 10, 54, 52, 48, 32, 51, 54, 48,
10, 50, 53, 53, 10. Each worker calls frame with the shared tree returned
by tree, worker times 360 divided by lanes and (worker plus one) times
360 divided by lanes. Return its result. For a quick one-sample check
the combined result for [1] gives [230400].

## Data

| x | y | z | radius | red | green | blue | material | parameter |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | -1000 | 6 | 1000 | 0.36 | 0.32 | 0.285 | 0 | 0 |
| 0 | 1.1 | 6.2 | 1.1 | 0.86 | 0.977 | 1 | 2 | 1.51 |
| -2.43 | 1.07 | 6.91 | 1.07 | 0.72 | 0.082 | 0.032 | 0 | 0 |
| 2.28 | 1.02 | 6.47 | 1.02 | 0.98 | 0.61 | 0.225 | 1 | 0.16 |
| -1.32 | 0.445 | 4.84 | 0.445 | 0.93 | 0.94 | 0.95 | 1 | 0.12 |
| 1.095 | 0.41 | 4.75 | 0.41 | 0.032 | 0.275 | 0.31 | 0 | 0 |
| 1.86 | 0.235 | 4.33 | 0.235 | 0.98 | 0.995 | 1 | 2 | 1.5 |
| -2.08 | 0.29 | 4.02 | 0.29 | 0.98 | 0.61 | 0.225 | 1 | 0.32 |
| 0.29 | 0.207 | 4.19 | 0.207 | 0.98 | 0.39 | 0.2 | 1 | 0.1 |
| -0.39 | 0.17 | 4.65 | 0.17 | 0.044 | 0.083 | 0.34 | 0 | 0 |
| -1.02 | 0.176 | 3.49 | 0.176 | 0.43 | 0.025 | 0.049 | 0 | 0 |
| -2.58 | 0.35 | 4.68 | 0.35 | 0.019 | 0.28 | 0.23 | 0 | 0 |
| -7.434 | 0.52 | 13.145 | 0.52 | 0.055 | 0.155 | 0.39 | 0 | 0 |
| 6.968 | 0.412 | 12.434 | 0.412 | 0.76 | 0.18 | 0.042 | 0 | 0 |
| -5.544 | 0.429 | 12.722 | 0.429 | 0.76 | 0.18 | 0.042 | 0 | 0 |
| -10.133 | 0.518 | 14.753 | 0.518 | 0.98 | 0.995 | 1 | 2 | 1.48 |
| -1.928 | 0.403 | 8.474 | 0.403 | 0.98 | 0.995 | 1 | 2 | 1.48 |
| -3.564 | 0.191 | 8.651 | 0.191 | 0.98 | 0.995 | 1 | 2 | 1.48 |
| -4.792 | 0.408 | 9.662 | 0.408 | 0.51 | 0.065 | 0.16 | 0 | 0 |
| 4.565 | 0.217 | 7.57 | 0.217 | 0.51 | 0.065 | 0.16 | 0 | 0 |
| 3.197 | 0.306 | 11.689 | 0.306 | 0.93 | 0.94 | 0.95 | 1 | 0.09 |
| 0.126 | 0.194 | 12.253 | 0.194 | 0.043 | 0.31 | 0.254 | 0 | 0 |
| 3.666 | 0.202 | 6.907 | 0.202 | 0.043 | 0.31 | 0.254 | 0 | 0 |
| 0.452 | 0.271 | 8.139 | 0.271 | 0.51 | 0.065 | 0.16 | 0 | 0 |
| 5.263 | 0.173 | 10.04 | 0.173 | 0.76 | 0.18 | 0.042 | 0 | 0 |
| -4.589 | 0.509 | 6.574 | 0.509 | 0.72 | 0.48 | 0.11 | 0 | 0 |
| 8.204 | 0.184 | 12.203 | 0.184 | 0.98 | 0.39 | 0.2 | 1 | 0.3 |
| -0.452 | 0.307 | 9.507 | 0.307 | 0.76 | 0.18 | 0.042 | 0 | 0 |
| -3.239 | 0.232 | 6.259 | 0.232 | 0.76 | 0.18 | 0.042 | 0 | 0 |
| 7.4 | 0.498 | 13.542 | 0.498 | 0.98 | 0.39 | 0.2 | 1 | 0.3 |
| -0.417 | 0.187 | 13.64 | 0.187 | 0.98 | 0.61 | 0.225 | 1 | 0.24 |
| 2.158 | 0.244 | 5.367 | 0.244 | 0.98 | 0.61 | 0.225 | 1 | 0.24 |
| -0.246 | 0.218 | 8.933 | 0.218 | 0.055 | 0.155 | 0.39 | 0 | 0 |
| 5.486 | 0.343 | 14.209 | 0.343 | 0.043 | 0.31 | 0.254 | 0 | 0 |
| -2.835 | 0.403 | 5.496 | 0.403 | 0.93 | 0.94 | 0.95 | 1 | 0.09 |
| 2.455 | 0.458 | 9.915 | 0.458 | 0.72 | 0.48 | 0.11 | 0 | 0 |
| -4.456 | 0.21 | 10.314 | 0.21 | 0.98 | 0.995 | 1 | 2 | 1.48 |
| 5.687 | 0.256 | 12.159 | 0.256 | 0.76 | 0.18 | 0.042 | 0 | 0 |
| 0.236 | 0.355 | 10.519 | 0.355 | 0.76 | 0.18 | 0.042 | 0 | 0 |
| 1.599 | 0.315 | 10.815 | 0.315 | 0.98 | 0.39 | 0.2 | 1 | 0.3 |
| -3.516 | 0.498 | 13.589 | 0.498 | 0.51 | 0.065 | 0.16 | 0 | 0 |
| 1.135 | 0.296 | 7.223 | 0.296 | 0.51 | 0.065 | 0.16 | 0 | 0 |
| 3.337 | 0.177 | 6.606 | 0.177 | 0.055 | 0.155 | 0.39 | 0 | 0 |
| -4.658 | 0.393 | 11.245 | 0.393 | 0.72 | 0.48 | 0.11 | 0 | 0 |
