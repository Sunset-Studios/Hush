Write just the double function run without parameters.
First, if length is less than 6 return minus one.
If length modulo 4 is not equal to 2 return minus one.
Start Node pointer head at NULL. Start integer i at six.
While i is less than length, set Node pointer p to the result of calling
leaf with i, set p's next to head, set head to p and add four to i.
Finally return trace of the result of calling build with head.

The ray origin and direction come first, then spheres in groups of four.
A forward ray sees a sphere. [0,0,0,0,0,1,0,0,5,1.5] gives [3.5].
No spheres means a miss. [0,0,0,1,0,0] gives [-1].
Incomplete input [0,0,0,0,0,1,2] gives [-1].
Even after a full sphere an incomplete group is invalid. [0,0,0,0,0,1,0,0,5,1,7] gives [-1].
