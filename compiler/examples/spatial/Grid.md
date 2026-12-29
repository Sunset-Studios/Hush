The program name is atlas. The structure name is point. Its fields are x, y
and id, all signed integers in that order. The index name is grid.
Build a growing spatial index. Group points by cell, using the column helper
for x and the row helper for y. Return the id field in insertion order.
Keep duplicates and allocate buckets as needed.
