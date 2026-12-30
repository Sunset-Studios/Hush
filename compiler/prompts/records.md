Map a library record to a persistent canvas item. Return one JSON object.
axes: two exact field paths for drawing horizontal and vertical coordinates.
state: array of exact field paths for quantities that change and must be carried forward between updates. Exclude coordinates, read-only outputs, forces and constant properties.
signal: one exact field path whose nonzero value triggers the requested highlight.
args: flat list of numeric constructor arguments AFTER the first coordinate pair. Use positive nonzero sizes and density.
fixed_args: flat numeric constructor arguments INCLUDING center coordinates for the stationary background item. Use [] if none.
fixed_set: object mapping field paths to numeric or boolean constants to keep the background item stationary. Disable dynamics on it but keep interaction. Use {} if none.
Use only listed paths. Never return code, pointers or nested arrays.
