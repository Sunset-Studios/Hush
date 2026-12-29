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
