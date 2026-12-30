Translate the requested behavior into a JSON object with a rules array. One rule per event or condition, in order.
event: "frame" for timers or the exact new command name for user input.
every: period in frames for timers, 1 for commands.
when: "always", "empty", "active" (nonempty), "full" or "signal" (any highlighted item).
actions: ordered list of {"call": existing action name, "value": numeric argument}. Use a separate call for each requested item. Use "input" to forward the command argument. Use "skip" with value 0 to suppress a frame update. Do not invent any extra events.
"remove_last" with value 0 removes ONE item, the most recently added item. Use "active" when a nonempty collection is required. "clear_all" with value 0 resets the ENTIRE scene.
