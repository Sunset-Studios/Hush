Describe a bounded, initially empty interactive canvas collection. Return only a JSON object.
width, height: pixel dimensions. capacity: integer item limit.
command: copy the requested command name exactly. Lowercase letters only, no arguments.
spawn: two coordinates for each new item. Use the string "value" for the user-supplied number and a number for the other coordinate.
radius: numeric disk radius in pixels.
background, color, highlight: six digit RGB hex strings without # for backdrop, ordinary disk and active signal respectively. Use contrasting colors.
panel: [center X, center Y, width, height] in pixels for a fixed background rectangle or null. All entries must be integers.
