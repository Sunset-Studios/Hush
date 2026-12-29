Each request is one stream of numbers. Insert with 1 followed by x, y and id.
Look up a cell with 2 followed by x and y. Clear with 3.
For each lookup append the count followed by the matching ids.
For example, [1,0,0,42,1,3,7,9,2,1,1,2,4,0] gives [2,42,9,0].
