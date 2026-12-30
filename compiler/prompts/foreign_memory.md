For public record access only, also include "memory" with exactly one key:
- To load a field, use {"read":"field"}.
- To store a value, use {"write":"field"}.
For arrays of records use "array.member" as the field name. Use exact names from the header, without indexes or pointers. The compiler supplies the index and stored value from the operation arguments.
Include the constructor in calls and its destructor in cleanup. A write can be followed by a function that reads the updated record and returns a number. Never add a field or an assignment to calls.
Example for changing the power of a sample and computing an average:
{"calls":["open_store","average"],"cleanup":["close_store"],"memory":{"write":"samples.power"},"success":0,"callback_return":0}
Use only the listed calls and exact field paths for the actual request.

For a formula, whole-array update or reduction, replace memory with kernel.
Use one zero-argument record constructor and one release. Example:
{"calls":["open_store"],"cleanup":["close_store"],"kernel":{"over":"samples.power","params":["gain"],"updates":[{"field":"samples.power","expr":"samples.power * gain + samples.bias"}],"result":"acc + samples.power"},"success":0,"callback_return":0}
over is a field path whose length sets the iteration count. Arrays refer to the current element, scalars to the owner. i is the zero-based index. params names the numeric inputs in order. acc starts at zero. Each iteration performs updates in order (use [] for read-only), then replaces acc with result. Use numeric formulas, comparisons, ?:, sqrt, abs, pow, min, max or declared float/double functions. No indexing, addresses, statements or code.
