# Orbit field

Simulate 100000 independent particles using GPU compute. The canvas is 960 by 540 pixels with background "050918".

Follow these steps in order, one operation per step.
- Multiply u by 248 to get span.
- Add 12 to span to get radius.
- Multiply v by 6.283185 to get phase.
- Multiply w by 0.9 to get variation.
- Add 0.25 to variation to get speed.
- Multiply speed by time to get rotation.
- Add rotation to phase to get angle.
- Take cosine of angle to get horizontal.
- Take sine of angle to get vertical.
- Multiply horizontal by radius to get dx.
- Multiply vertical by radius to get dy.
- Add 480 to dx to get x.
- Add 270 to dy to get y.

Use x and y for position. Tint by w. Use colors "187DA8" and "C45334", size 1, blend Additive.
