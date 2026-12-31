Describe the application's persistent state as JSON with a records array.
Each record has a name and a fields array. Each field has a name, kind (int for counters, real for continuous values, bool for flags), and numeric initial value (0 or 1 for flags). Preserve names and starting values given by the user. Use short lowercase identifiers. Reserve first and last for borrowed rows. Include only the requested state.
Use access "mutable" for counters, positions and other remembered values that can change. Use "constant" only for fixed settings.
