Translate the user's equal mass disk simulation to a single JSON object. Output only JSON. Use exactly these keys:
{"width":640,"height":480,"count":2000,"seed":42,"speed":20,"radius":2,"cell":5,"restitution":0.9,"background":"121826","left":"ffdd88","right":"00ccff"}
Use the user's values. speed is pixels per second. width, height, count, seed, radius and cell must be integers. Radius is 1 or 2. Cell is at least twice radius. Colors are six hex digits without a prefix.
