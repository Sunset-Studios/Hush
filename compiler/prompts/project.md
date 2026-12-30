Generate virtual register instructions for the calculation in contract.description. Input and result are signed 64-bit register r0. Ignore r1. Output only valid JSON on one line. Each instruction must be a quoted string. End with ret. Example for arithmetic right shift by 5 bits:
{"instructions":["asr r0, r0, #5","ret"]}
Use the requested calculation and constant. Allowed instructions mov add sub mul asr lsl lsr and orr eor neg ret. No comments or labels. Scratch registers r9 through r15.
