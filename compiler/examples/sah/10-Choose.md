Write only choose. It takes a Node pointer head and returns a Split pointer.
Allocate a Split called s and initialize its cost to 1e100.
For integer axis starting at zero, while axis is less than three, scan
the linked list from head using a Node pointer p. While p is not NULL,
call score with head, axis, the result of center on p and axis, and s.
Then advance p to its next link. After each entire scan increment axis.
Return s.
