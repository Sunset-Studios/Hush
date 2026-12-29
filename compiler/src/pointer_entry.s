.text
.globl _hush_run
.p2align 2
_hush_run:
    stp x29, x30, [sp, #-96]!
    mov x29, sp
    stp x19, x20, [sp, #16]
    stp x21, x22, [sp, #32]
    stp x23, x24, [sp, #48]
    stp x25, x26, [sp, #64]
    stp x27, x28, [sp, #80]
    mov x27, x5
    mov x28, x6
    mov x19, x0
    mov x20, x1
    mov x21, x2
    mov x22, x3
    mov x23, #FUEL_LIMIT
    mov x24, #128
    mov x25, sp
    mov x26, x4
    // ENTRY
Lsuccess:
    mov x1, #0
    b Lfinish
Lreadonly:
    mov x1, #10
    b Lfinish
Lbyte:
    mov x1, #9
    b Lfinish
Lnull:
    mov x1, #6
    b Lfinish
Lbounds:
    mov x1, #4
    b Lfinish
Lfull:
    mov x1, #5
    b Lfinish
Ldiv:
    mov x1, #1
    b Lfinish
Llimit:
    mov x1, #3
    b Lfinish
Loverflow:
    mov x1, #2
    b Lfinish
Lnonfinite:
    mov x1, #8
    b Lfinish
Lmissing:
    mov x1, #7
Lfinish:
    mov sp, x25
    ldp x19, x20, [sp, #16]
    ldp x21, x22, [sp, #32]
    ldp x23, x24, [sp, #48]
    ldp x25, x26, [sp, #64]
    ldp x27, x28, [sp, #80]
    ldp x29, x30, [sp], #96
    ret
