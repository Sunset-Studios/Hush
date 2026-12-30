Translate the requested behavior into a JSON object with a rules array. One rule per event or condition, in order.
event: "frame" for timers or the exact new command name for user input.
every: period in frames for timers, 1 for commands.
when: "always", "empty", "active" (nonempty), "full" or "signal" (any highlighted item).
actions: ordered list of {"call": existing action name, "value": numeric argument}. Use a separate call for each requested item. Use "input" to forward the command argument. Special calls "clear" and "skip" take 0. Clear removes all items. Skip suppresses this frame's normal update. Do not invent any extra events.
For removal of the last item use "pop" with value 0. Use the "active" guard for an action requiring a nonempty collection.
