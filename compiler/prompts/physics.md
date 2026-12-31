Translate the playground into one JSON object. Copy every object name exactly. Preserve the listed order in each array. Use numbers in pixels and seconds. Return these keys only:
width, height, gravity (positive down), radius (shared disk radius).
bodies: array of movable disks with keys id (name), x, y, vx, vy. Use zero for omitted velocities.
obstacles: array of fixed disks with keys id, x, y.
constraints: array of rigid rods with keys id, a (first endpoint name), b (second endpoint name), length. Endpoints are disk names, never indices. Include each rod once.
