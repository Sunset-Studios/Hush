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

Define only the Ray structure. Its first seven floating-point fields in order are x, y, z, u, v, w and limit. Next it has an integer field named index. The last field is a pointer to Interval named span.

## Film

Define only the Film structure. Its nine floating-point fields in order
are red, green, blue, a, b, c, x, y and z. Next come two integer fields
named seed and direct, then two Ray pointers named ray and shadow.

## Leaf

Write just the function leaf. It takes integer i and returns a Node pointer.
Read sphere center x, y, z and radius r from four consecutive positions
in the global double array data starting at i. Allocate a Box called b.
Its lx, ly and lz are respectively x, y and z minus r. Its hx, hy and hz
are x, y and z plus r. Allocate a Node called p. Assign b to its box
pointer, set its offset to i and return p. All other fields are already zero.

## Union

Write only merge, returning a Box pointer given two Box pointers a and b.
The very first statement must return b immediately if a is NULL.
Only after that early return, allocate a new Box c.
For each of lx, ly and lz, set the field on c to the minimum of the
same fields on a and b. For hx, hy and hz do the same using the maximum.
Return c.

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

Write only the double function hit taking integer i and Ray pointer r.
The read-only global array data contains doubles. Use double locals.
Read sphere center ax, ay, az and radius from four consecutive slots
of data beginning at index i. Set x to r's x minus ax, y to r's y minus
ay and z to r's z minus az. Let b be x times r's u plus y times r's v
plus z times r's w. Let c be x squared plus y squared plus z squared minus
radius squared. Compute h as b squared minus c. If h is negative return
minus one. Let middle be negative b and span be the square root of h.
If middle minus span exceeds 0.00001 return middle minus span.
Otherwise return middle plus span.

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

Write only the double function draw taking a Film pointer f. Multiply
the integer seed field of f by 48271, then take the remainder modulo
2147483647. Store this remainder back in f's seed field.
Return f's updated seed divided by 2147483647.0.

## Signed sample

Define only the double function jitter taking Film pointer f.
Set double t to the result of calling draw with f.
Return twice t minus one.

## Direction

Write only the integer function direction taking Film pointer f.
Start doubles x, y, z and l at zero. While l is less than 1e-10 or
greater than one, set x to the result of jitter called with f.
Set y to the result of jitter called with f. Set z to the result
of jitter called with f.
Then set l to x squared plus y squared plus z squared inside that loop.
After the loop replace l with its square root. Set f's x, y and z to
x divided by l, y divided by l and z divided by l respectively. Return zero.

## Aim

Write only the integer function aim with Ray pointer r and doubles x, y, z.
Let double l be the square root of the sum of the squares of x, y and z.
Set r's u to x divided by l, r's v to y divided by l and r's w to z divided
by l. Return zero.

## Gather

Write only the integer function gather taking Film pointer f, doubles r, g and b.
Set f's red to its current red plus f's a times r. Set f's green to its
current green plus f's b times g. Set f's blue to its current blue plus
f's c times b. Return zero.

## Daylight

Write only the integer function daylight with Film pointer f.
Let Ray pointer r be f's ray. Set double t to the square root of the
maximum of zero and r's v.
If f's direct equals zero, compute the solar highlight as follows.
Set double x to r's u plus 0.48, y to r's v minus 0.72 and z to r's w
plus 0.5. Let double d be x squared plus y squared plus z squared.
Let double sun be the maximum of zero and one minus 32 times d.
Call gather with f, 9 times sun, 7 times sun and 5 times sun.
After the conditional, return the result of calling gather with f,
1.01 minus 0.96 times t, 1.13 minus 0.89 times t, 1.34 minus 0.61 times t.

## Glass

Write only the integer function glass taking Film pointer f followed
by five doubles x, y, z, c and eta. Set Ray pointer r to f's ray.
For refraction let double k be one minus eta squared times (one minus c squared).
For Schlick reflectance let double b be (one minus eta) divided by
(one plus eta), double m be one minus c and double fresnel be b squared
plus (one minus b squared) times m times m times m times m times m.
Start double a at eta and double d at zero. If k is nonpositive or
the result of calling draw with f is below fresnel, set a to one
and d to twice c. Otherwise set d to eta times c minus the square root of k.
Call aim with r and three components. They are a times r's u plus d times x,
a times r's v plus d times y and a times r's w plus d times z.
Return one.

## Mask

Write only the double function mask with doubles c and a.
Compute double t as a squared plus (one minus a squared) times c times c.
Return twice c divided by the sum of c and the square root of t.

## Polished metal

Write only the integer function metal with Film pointer f, integer i and
doubles x, y, z and c. Set Ray pointer r to the value of f's ray field. The global array
data contains doubles. All numeric locals are doubles.
Read double roughness from data at index (i plus 8). Let a be roughness times roughness. Call direction with f.
Let p be x times f's x plus y times f's y plus z times f's z.
Let u be the result of calling draw with f. If one minus p squared is
less than 1e-10 or c is less than 1e-9 return zero.
For the GGX half vector compute slope as a times the square root of
(u divided by (one minus u)). Set s to slope divided by the square root
of (one minus p squared). Set h to one divided by the square root of
(one plus slope squared). Set j to (x plus s times (f's x minus p times x))
times h. Set k to (y plus s times (f's y minus p times y)) times h.
Set l to (z plus s times (f's z minus p times z)) times h.
Let v be the negative of the sum of j times r's u, k times r's v and
l times r's w. If v is nonpositive return zero.
Call aim with r, r's u plus twice v times j, r's v plus twice v times k
and r's w plus twice v times l. Set o to x times r's u plus y times
r's v plus z times r's w. If o is nonpositive return zero.
Let incoming be the result of calling the function mask with c and a.
Let outgoing be the result of calling the function mask with o and a.
Let weight be (incoming times outgoing times v) divided by (c times h).
Let m be one minus the minimum of one and v. Let b be m times m times m times m times m.
Read doubles red, green and blue from the global array data at indices
(i plus four), (i plus five) and (i plus six) respectively.
Set f's a to f's a times weight times (b plus (one minus b) times red).
Set f's b to f's b times weight times (b plus (one minus b) times green).
Set f's c to f's c times weight times (b plus (one minus b) times blue).
Return one.

## Clay

Write only the integer function clay taking Node pointer root, Film
pointer f and three doubles x, y, z. Let Ray pointer s be f's shadow
and Ray pointer r be f's ray. Copy r's x, y and z to s's x, y and z.
Call direction with f. Call aim with s, negative 0.48 plus 0.085 times
f's x, 0.72 plus 0.085 times f's y, negative 0.5 plus 0.085 times f's z.
Let double c be s's u times x plus s's v times y plus s's w times z.
If c is positive, set s's index to minus one and s's limit to 1e6.
Call trace with root and s. If s's index remains negative call gather
with f, 1.65 times c, 1.32 times c and 0.96 times c. End the positive case.
Always call direction with f again. If x times f's x plus y times f's y
plus z times f's z is below -0.9999999999 return zero. Call aim with r,
x plus f's x, y plus f's y and z plus f's z. Return one.

## Scatter

Write only the integer function scatter taking Node pointer root and Film pointer f.
Let Ray pointer r be f's ray and integer i be r's index. The global array data
contains doubles. Read sphere center ax, ay, az and radius from the first
four consecutive positions of data beginning at index i.
Set r's x to r's x plus r's u times r's limit.
Set r's y to r's y plus r's v times r's limit.
Set r's z to r's z plus r's w times r's limit.
Set double x to (r's x minus ax) divided by radius, double y to
(r's y minus ay) divided by radius and double z to (r's z minus az) divided by radius.
Let double c be the negative of the sum of r's u times x, r's v times y
and r's w times z.
Return the result of calling material with root, f, i, x, y, z and c.

## Material

Write only the integer function material taking Node pointer root, Film pointer f,
integer i and doubles x, y, z and c. Use the global read-only array data of doubles.
Set double kind to data at index (i plus seven), double eta to data at index (i plus eight).
Set f's direct to whether kind is zero.
If c is negative, set x to negative x, y to negative y, z to negative z and c to negative c.
Otherwise if kind equals two set eta to 1.0 divided by eta.
After this conditional set c to the minimum of c and one.
If kind equals one return the result of calling metal with f, i, x, y, z and c.
Read doubles red, green and blue from data at indices (i plus four), (i plus five)
and (i plus six) respectively.
Set f's a to f's a times red, f's b to f's b times green and f's c to f's c times blue.
If kind equals two return the result of calling glass with f, x, y, z, c and eta.
Otherwise return the result of calling clay with root, f, x, y and z.

## Path

Write only the integer function path with Node pointer root and Film pointer f.
Set Ray pointer r to f's ray. Set f's a, b and c to one, and f's direct
to zero. Start integer d at zero. While d is less than twelve, set r's
index to minus one and r's limit to 1e6. Call trace with root and r.
If r's index is negative return daylight called with f. If scatter called
with root and f returns zero, return zero. Increment d at the end of the loop.
After the loop return zero.

## Develop

Write only the integer function develop taking double sum and integer samples.
Set double x to 0.64 times sum divided by samples. For the ACES fit set
double y to the product of x and (2.51 times x plus 0.03), divided by
(x times (2.43 times x plus 0.59) plus 0.14).
Return byte called with 255.999 times the square root of the minimum of one and y.

## Pixel

Write only the integer function pixel taking Node pointer root, Film pointer f,
integer col, integer row and integer samples. Set f's red, green and blue
to zero. Set f's seed to one plus (row times 640 plus col) times 7919.
Set Ray pointer r to f's ray. Start integer j at zero. While j is less
than samples, do the following.
For subpixel jitter set double x to (col plus draw of f minus 320) divided
by 494.0. Let double y be (180 minus row minus draw of f) divided by 494.0,
then subtract 0.147 from y.
Start doubles a and b at two. While a squared plus b squared exceeds one,
set a to the result of jitter called with f, then set b to jitter called with f.
After that inner loop scale both a and b by 0.068.
Set r's x to a, r's y to 1.68 plus b and r's z to zero. Call aim with
r, 6.2 times x minus a, 6.2 times y minus b and 6.2. Call path with root
and f. Increment j. End the sample loop.
Call develop with f's red and samples, then with f's green and samples,
then with f's blue and samples. Return zero.

## Frame

Define the function named frame returning int. It takes three arguments in
order, Node pointer root, integer row and integer end.
Allocate a Film pointer f using alloc with type Film.
Set f's ray to the result of calling camera without arguments.
Set f's shadow to another call to camera without arguments.
Set integer samples to 96. If length is positive change samples to one.
Start integer pixels at zero. While row is less than end, start integer col
at zero. While col is less than 640, call pixel with root, f, col, row
and samples. Increment col and pixels after each pixel. Increment row
after each complete row. Return pixels after both loops.
Only output the definition of frame.

## Run

Define the entry function named run with return type int and no parameters. Include the full function signature and body.
Only when the global integer worker equals zero, output the P6 header by calling byte once for each of these decimal values,
in this exact order. 80, 54, 10, 54, 52, 48, 32, 51, 54, 48, 10, 50, 53, 53, 10.
After that block, compute integer start as worker times 360 divided by the global integer lanes. Set integer end to (worker plus one) times 360 divided by lanes. Return the result of calling frame with three arguments, the result of tree with no arguments, start and end.
The combined result for a quick preview [1] gives [230400].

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
