Write only the integer function slabs, taking a Box pointer b.
Create an Interval pointer t using alloc with type Interval.
Set t's near to zero and t's far to 1e100.
The clip function takes five arguments. Call clip with t, input at index 0,
input at index 3, b's lx, b's hx. If the result is zero return zero.
Call clip with t, input at index 1, input at index 4, b's ly, b's hy.
If the result is zero return zero. Return the result of calling clip with
t, input at index 2, input at index 5, b's lz, b's hz.
