Write just the function leaf. It takes integer i and returns a Node pointer.
Read sphere center x, y, z and radius r from four consecutive input positions
starting at i. Allocate a Box called b. Its lx, ly and lz are respectively
x, y and z minus r. Its hx, hy and hz are x, y and z plus r.
Allocate a Node called p. Assign b to its box pointer, set its offset to i
and return p. All other fields are already zero.
