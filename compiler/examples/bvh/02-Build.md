Write only the build function. It returns a Node pointer and takes two
integers lo and hi. Build a balanced bounding volume hierarchy over the
points between lo inclusive and hi exclusive.

If lo is greater than or equal to hi, return NULL immediately.
Allocate one fresh Node called p. If hi minus lo is one, this is a leaf.
Read x at input position two plus twice lo, and y at position three plus
twice lo. Set p's xmin and xmax both to x. Set ymin and ymax both to y.
Return p immediately.

Otherwise mid is the integer average of lo and hi. Set p's left child to
the result of calling build on lo and mid. Set its right child to the
result of calling build on mid and hi. Set xmin to the smaller of the
two children's xmin fields, and similarly for ymin. Use the larger of
the children's xmax fields for xmax and the larger ymax for ymax. Return p.
