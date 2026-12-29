Generate ARM64 for the calculation in contract.description. Input and result are signed 64-bit register x0. Ignore x1. Output only valid JSON on one line. Each instruction must be a quoted string. End with ret. Example for arithmetic right shift by 5 bits:
{"instructions":["asr x0, x0, #5","ret"]}
Use the requested calculation and constant. Allowed instructions mov add sub mul asr lsl lsr and orr eor neg ret. No comments or labels. Scratch registers x9 through x15.
