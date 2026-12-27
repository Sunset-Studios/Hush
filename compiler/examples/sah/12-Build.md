Write only build, returning a Node pointer given Node pointer head.
If head is NULL or its next is NULL, return head immediately.
Get a Split pointer s by calling choose on head. If its cost is still
1e100, put head in s's low field, put head's next in s's high field and
clear head's next to NULL, in that order. Otherwise call partition on
head and s. Allocate a new Node p. Set its left and right pointers to
recursive builds of s's low and high lists respectively. Set p's box to
the result of merge on its left child's box and right child's box.
Return p.
