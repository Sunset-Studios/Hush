// Spatial placement replays require identical binary32 results across CPU
// and GPU. Clamp the bit pattern of finite products before addition so a
// relaxed shader compiler cannot fuse the operations.
fn product(a: f32, b: f32) -> f32 {
    return bitcast<f32>(min(bitcast<u32>(a * b),0xff7fffffu));
}
fn scale2(a: vec2f, b: f32) -> vec2f {return vec2f(product(a.x,b),product(a.y,b));}
fn dot2(a: vec2f, b: vec2f) -> f32 {return product(a.x,b.x) + product(a.y,b.y);}

// Digit recurrence on normalized significands. Nonzero coordinate
// differences in the bounded disk canvas are normal numbers.
fn disk_sqrt(x: f32) -> f32 {
    if x == 0.0 {return 0.0;}
    let bits = bitcast<u32>(x);
    if (bits >> 23u) == 0u || (bits >> 23u) == 255u {return sqrt(x);}
    let e = i32(bits >> 23u) - 127;
    var rem = ((bits & 0x7fffffu) | 0x800000u) << (u32(e) & 1u);
    var root = 0u;
    for (var bit = 0x800000u; bit > 0u; bit = bit >> 1u) {
        let trial = 2u * root + bit;
        if rem >= trial {rem = rem - trial;root = root + bit;}
        rem = rem * 2u;
    }
    // rem is twice the integer remainder after the last bit.
    root = root + u32(rem > 2u * root);
    return bitcast<f32>((u32((e >> 1u) + 126) << 23u) + root);
}

fn disk_div(x: f32, y: f32) -> f32 {
    if x == 0.0 {return x;}
    let a = bitcast<u32>(abs(x));
    let b = bitcast<u32>(y);
    // Force inputs can be subnormal. Never wrap an exponent into the sign bit.
    if (a >> 23u) == 0u || (a >> 23u) + 126u <= (b >> 23u) || (a >> 23u) == 255u {return x / y;}
    var rem = (a & 0x7fffffu) | 0x800000u;
    let den = (b & 0x7fffffu) | 0x800000u;
    var exp = 126u + (a >> 23u) - (b >> 23u);
    if rem < den {rem = rem * 2u;exp = exp - 1u;}
    var q = 0u;
    for (var bit = 0x800000u; bit > 0u; bit = bit >> 1u) {
        if rem >= den {rem = rem - den;q = q + bit;}
        rem = rem * 2u;
    }
    q = q + u32(rem > den || (rem == den && (q & 1u) != 0u));
    return bitcast<f32>(((exp << 23u) + q) | (bitcast<u32>(x) & 0x80000000u));
}
