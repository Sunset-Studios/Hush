Resolve only an explicit exchange BETWEEN items in the latest instruction. Do not infer it from movement, walls, forces or pass-through. Return only JSON with three keys:
"evidence": the exact words requesting a pair exchange copied verbatim from the latest instruction, empty string if absent.
"distance": numeric cutoff. Touching means twice the item radius.
"transfer": choose "none", "swap" (exchange projected components preserving energy) or "average" (equalize projected components).
Default answer for no explicit exchange, including pass-through and wall bounces: {"evidence":"","distance":0,"transfer":"none"}.
