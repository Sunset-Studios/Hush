Build a 640 by 360 SDL2 rigid-body sandbox with Physac. Start empty.
The command "drop" takes an X coordinate and adds a gold disk of radius 10 at Y=30.
Run 10 updates per frame using all library defaults, including gravity and timing.
Include a fixed rectangular floor 640 by 20 centered at (320, 350) and draw it.
Disks collide with each other and the floor. Turn grounded disks red.
Save and load the scene with SQLite. Allow up to eight disks and sustain 60 FPS.

## Behavior
Every 30 frames, if the scene is empty, drop a disk at 160.
The command "twin" always drops two disks, one at 200 and one at 440.
The command "undo" removes only the last disk if any are active, keeping all others.
The command "row" drops four evenly spaced disks starting at 80 with spacing 120 in a single loop.
