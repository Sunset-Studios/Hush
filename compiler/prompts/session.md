Select public C functions for one batch of records. Return a JSON object only.
advance: function that updates the system one step.
begin: function that initializes the system.
end: function that closes the system and releases all resources.
Select three distinct void(void) functions for these keys.
create: name of the constructor for each interactive item.
fixed: name of a constructor for a permanent background item, or null if none requested.
configure: use {} to keep library defaults. Only supply an override when explicitly asked, mapping each configuration function to its numeric arguments in the documented units.
All names must be exact, without parentheses. Never supply code.
steps: number of library updates per canvas frame. Copy the requested count exactly. Canvas coordinates increase right and down.
