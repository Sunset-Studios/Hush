//! WebGPU worker entry point for the same four-target walk as Metal/Vulkan.
//! Rebuild using npm run build:gravity at the repo root.
#[allow(unused_unsafe)] // NEON operations need unsafe blocks, SIMD128 aliases do not.
mod gravity;
// Map the NEON operations used by the shared traversal to SIMD128.
mod simd {
    use std::arch::wasm32::*;
    pub use std::arch::wasm32::{
        f32x4_add as vaddq_f32, f32x4_lt as vcltq_f32, f32x4_mul as vmulq_f32,
        f32x4_splat as vdupq_n_f32, f32x4_sub as vsubq_f32, u32x4_add as vaddq_u32,
        u32x4_eq as vceqq_u32, u32x4_ge as vcgeq_u32, u32x4_lt as vcltq_u32,
        u32x4_splat as vdupq_n_u32, u32x4_sub as vsubq_u32, v128 as float32x4_t,
        v128_and as vandq_u32, v128_andnot as vbicq_u32, v128_not as vmvnq_u32,
        v128_or as vorrq_u32,
    };
    pub fn vbslq_f32(mask: v128, a: v128, b: v128) -> v128 {
        v128_bitselect(a, b, mask)
    }
    pub fn vreinterpretq_f32_u32(v: v128) -> v128 {
        v
    }
    pub fn vreinterpretq_u32_f32(v: v128) -> v128 {
        v
    }
    pub fn vshrq_n_u32<const N: u32>(v: v128) -> v128 {
        u32x4_shr(v, N)
    }
    pub fn vmaxvq_u32(v: v128) -> u32 {
        let m = u32x4_max(v, i32x4_shuffle::<2, 3, 0, 1>(v, v));
        u32x4_extract_lane::<0>(m).max(u32x4_extract_lane::<1>(m))
    }
    pub fn vaddvq_u32(v: v128) -> u32 {
        let s = u32x4_add(v, i32x4_shuffle::<2, 3, 0, 1>(v, v));
        u32x4_extract_lane::<0>(s) + u32x4_extract_lane::<1>(s)
    }
    pub unsafe fn vld1q_u32(ptr: *const u32) -> v128 {
        v128_load(ptr.cast())
    }
    pub unsafe fn vld4q_f32(ptr: *const f32) -> (v128, v128) {
        let a = v128_load(ptr.cast());
        let b = v128_load(ptr.add(4).cast());
        let c = v128_load(ptr.add(8).cast());
        let d = v128_load(ptr.add(12).cast());
        let l = i32x4_shuffle::<0, 1, 4, 5>(a, b);
        let r = i32x4_shuffle::<0, 1, 4, 5>(c, d);
        (
            i32x4_shuffle::<0, 2, 4, 6>(l, r),
            i32x4_shuffle::<1, 3, 5, 7>(l, r),
        )
    }
    #[allow(non_camel_case_types)]
    pub struct float32x4x2_t(pub v128, pub v128);
    pub unsafe fn vst2q_f32(ptr: *mut f32, pair: float32x4x2_t) {
        v128_store(ptr.cast(), i32x4_shuffle::<0, 4, 1, 5>(pair.0, pair.1));
        v128_store(
            ptr.add(4).cast(),
            i32x4_shuffle::<2, 6, 3, 7>(pair.0, pair.1),
        );
    }
}

use std::cell::RefCell;
thread_local! {static BANK:RefCell<Vec<u32>>=const{RefCell::new(Vec::new())};}

// One reusable linear bank per isolated worker. Indices and sizes are words.
#[no_mangle]
pub fn reserve(words: usize) -> *mut u32 {
    BANK.with_borrow_mut(|bank| {
        bank.resize(words, 0);
        bank.as_mut_ptr()
    })
}
#[no_mangle]
pub fn run(
    code: usize,
    n: usize,
    top: usize,
    scan: usize,
    agg: usize,
    begin: usize,
    end: usize,
    extent: f32,
    eps: f32,
) -> i32 {
    BANK.with_borrow_mut(|bank| {
        let (input, out) = bank.split_at_mut(code + 4 * n + top + scan + agg);
        let (program, input) = input.split_at(code);
        let (rows, input) = input.split_at(n * 4);
        let (nodes, input) = input.split_at(top);
        let (offsets, data) = input.split_at(scan);
        let words = program.as_chunks::<4>().0;
        let depth = words[1][2];
        let mut rest = &words[2..];
        let [_, _, prune, accept, x, y] = std::array::from_fn(|_| {
            let len = rest.iter().position(|v| v[0] == 14).unwrap() + 1;
            let (a, b) = rest.split_at(len);
            rest = b;
            a
        });
        let Some(kernel) = gravity::kernel(prune, accept, x, y) else {
            return 0;
        };
        // SAFETY: the bank contains exactly four aligned f32 bit patterns per leaf.
        let leaves = unsafe { std::slice::from_raw_parts(rows.as_ptr().cast::<[f32; 4]>(), n) };
        let mut stats = [0; 5];
        for i in (begin..end).step_by(4) {
            let Ok(group) = gravity::walk::<false>(
                kernel, i, leaves, nodes, offsets, data, depth, extent, eps, &mut stats,
            ) else {
                return -1;
            };
            for (j, xy) in group.iter().enumerate() {
                let at = 2 * (i - begin + j);
                out[at..at + 2].copy_from_slice(&xy.map(f32::to_bits));
            }
        }
        1
    })
}
