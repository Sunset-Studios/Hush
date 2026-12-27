Write only the entry function run, which takes no arguments and returns an
integer. Return minus one if length is less than two or odd. The first
two integers are the query position and the rest are pairs of coordinates.
The number of points is length minus two, divided by two. Call build
with zero and that number to get a Node pointer named root. Return
the result of count with root, the first input integer and the second
input integer. Count duplicate points separately.

For example [4,5,4,5,8,7,4,5] gives [2].
An empty collection [0,0] gives [0].
A query inside the overall bounds can miss. [1,1,0,0,2,2] gives [0].
