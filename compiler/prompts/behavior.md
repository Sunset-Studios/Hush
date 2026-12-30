Translate English into a JSON object with a rules array. One rule per event or condition, in order.
event: "frame" for timers or the exact new command name for user input.
every: period in frames for timers, 1 for commands.
when: a numeric condition string. Use "1" for always, "count == 0" for empty and "count > 0" for nonempty. Other variables are capacity, tick, signal (number of highlighted items), input (command argument).
actions: ordered list. call is an existing action. Use "remove_last" for removing one item and "clear_all" for clearing everything. "skip" suppresses a frame update. Prefix another command with @ only for explicit composition. Never call the event itself.
repeat: integer, normally 1. value: arithmetic expression string, "0" if unused.
For a loop produce exactly ONE action. Use i for its zero-based index. Example: five evenly spaced values starting at 10 with spacing 7 means repeat 5 and value "10 + i * 7". Do not duplicate a repeated action.
