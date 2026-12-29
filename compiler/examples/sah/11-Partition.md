Write only the integer function partition with Node pointer p and Split
pointer s. While p is not NULL save its next pointer in a Node pointer q.
If center of p and s's axis is strictly less than s's cut, prepend p to
s's low list by setting p's next to s's low and then s's low to p.
Otherwise do the same for s's high list. Advance p to q every time.
Return zero after the loop.
