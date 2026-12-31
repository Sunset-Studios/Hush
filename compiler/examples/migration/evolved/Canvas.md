Make a 128 by 128 black canvas with two named collections.
The lamps collection contains two lamps with stable IDs green, red in that order. Initialize level to ten plus ten times the index, then add one to level each tick. Lamps are invisible.
The dots collection contains two dots with stable IDs east, west in that order. Initialize choice to the index and y to zero. Each tick set y to the previous level of the lamp selected by choice, using lamps[choice].level. Draw a white square of size 2 at x equal to the index and y equal to y. No commands.

## Migration
In lamps rename x to level. Multiply the old value by 2 and then add 5. When lamps are deleted, redirect references to green. Use tick lifetime.