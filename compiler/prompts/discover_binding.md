Read the supplied C header to bind a lossless RGB image codec. Select the two memory functions, avoiding file I/O. Return only ONE flat JSON object. Every value must be a single C identifier copied from the header. Use exactly these keys:
"encode" = function returning compressed bytes
"decode" = function returning pixels
"record" = typedef for the image descriptor
"width" = descriptor member for pixel width
"height" = descriptor member for pixel height
"channels" = descriptor member for channel count
"size_parameter" = decode function's integer argument for compressed byte count
"channels_parameter" = decode function's integer argument for desired channels
"release" = function used to free the allocated memory
Do not include types, pointer marks, code or explanations.
