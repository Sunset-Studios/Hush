Select public C functions for one batch of records. Return a JSON object only.
begin, advance, end: names of three different void(void) functions to initialize, update once and shut down the whole system.
create: name of the constructor for each interactive item.
fixed: name of a constructor for a permanent background item, or null if none requested.
configure: object mapping configuration function names to arrays of numeric arguments. Use the requested time units from the API. Omit unnecessary settings.
All names must be exact, without parentheses. Never supply code.
Canvas coordinates start in the top left. Right and down are POSITIVE. Use the canvas clock for fixed updates. Each tick lasts 16.666667 milliseconds (0.016666667 seconds). Select the value matching the documented unit.
