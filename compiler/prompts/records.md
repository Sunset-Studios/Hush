Choose exact field names from the public record. Return one JSON object with four strings.
axes: name of the vector holding the item's current coordinates.
state: name of the other vector to restore to continue motion after saving and loading.
signal: boolean status field reported by the library when the highlight should appear.
disable: master enable flag for the entire item. Set it false to suspend all updates while retaining interactions. Avoid flags that constrain only one property. Use null when no fixed item is requested.
Use the field documentation. Never invent a field, code or value.
