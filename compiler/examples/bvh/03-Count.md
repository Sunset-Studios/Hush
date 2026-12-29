Write only the integer function count. The Node type already exists.
The arguments are a Node pointer p and two integers x and y.
Return zero if p is NULL. Prune the entire subtree by returning zero
if x is less than p's xmin or greater than its xmax or if y is less than
p's ymin or greater than its ymax. Otherwise if p's left pointer is NULL
then return one. Otherwise return the sum of count on the left child
and count on the right child, passing x and y unchanged to both.
