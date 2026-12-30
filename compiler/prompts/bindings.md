Select native operations for the user's application. Return only a JSON object with key "operations" whose value is an array of unique strings. Use only these exact identifiers:
- "sdl2.window" for a graphical window with keyboard input
- "sqlite.save" to persist the simulation or application state
- "sqlite.load" to restore saved state
- "libpng.screenshot" to export the current frame as a PNG image
Include every requested operation, omit others. Never invent paths, SQL, symbols or code.
