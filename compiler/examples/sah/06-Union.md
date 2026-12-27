Write only merge, returning a Box pointer given two Box pointers a and b.
If a is NULL return b. Otherwise allocate a new Box c. For each of lx, ly
and lz, set the field on c to the minimum of the same fields on a and b.
For hx, hy and hz do the same using the maximum. Return c.
