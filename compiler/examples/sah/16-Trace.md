Write only the double function trace taking a Node pointer p.
Return minus one if p is NULL. Call the function named slabs with p's box
as the argument and return minus one if the result is zero.
If p's left is NULL return the result of calling sphere with p's offset.
Let doubles a and b be recursive trace results for p's left and right
respectively. Return b if a is negative, return a if b is negative,
otherwise return the minimum of a and b.
