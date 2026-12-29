Write only the double function sphere taking integer i. For ray-sphere
intersection use doubles x, y, z for the origin at input positions zero,
one and two minus the sphere center at positions i, i plus one and i plus
two respectively. Read doubles u, v, w from positions three, four, five
and radius r from i plus three.
Let a be the sum of squares of u, v and w. Let b be x times u plus y times
v plus z times w. Let c be the sum of squares of x, y and z minus r squared.
Let h be b squared minus a times c. Return minus one if h is negative
or a is zero. Compute double middle as the negative of b divided by a.
Compute double span as the square root of h divided by a.
If middle minus span is nonnegative return middle minus span.
If middle plus span is nonnegative return middle plus span. Return minus one.
