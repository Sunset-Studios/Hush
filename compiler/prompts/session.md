Select public C functions for one batch of records. Return a JSON object only.
advance: function that updates the system one step.
begin: function that initializes the system.
end: function that closes the system and releases all resources.
Select three distinct void(void) functions for these keys.
create: name of the constructor for each interactive item.
fixed: name of a constructor for a permanent background item, or null if none requested.
configure: object mapping configuration function names to arrays of numeric arguments. Use the requested time units from the API. Omit unnecessary settings.
All names must be exact, without parentheses. Never supply code.
Canvas coordinates start in the top left. Right and down are POSITIVE. steps: number of updates per canvas frame, default 1. A frame lasts 16.666667 milliseconds. For multiple updates use the requested substep interval for each call, in the API's units.
