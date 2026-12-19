// Streaming between a mapped WebGPU tile and Drip's CPU planes. The dye
// quartet is two packed half pairs (Stored in common.wgsl). CPU Cell and
// the two layers of oil keep their full precision. All scratch here is
// synchronous and independent of a suspended fluid step.
typedef struct {
    Color dye, lower;
    float height, base;
    unsigned code, below;
} PastePixel;
typedef struct {
    float water, mass;
    unsigned rg, bf;
    float fixed, height;
} WashPixel;
_Static_assert(sizeof(PastePixel) == 48 && sizeof(WashPixel) == 24, "GPU tile layout");
static union { PastePixel paste[N]; WashPixel film[N]; } mapped;
static float lowerPaint[N][6];
API(mappedTile) void *mappedTile(void) { return &mapped; }
API(lowerTile) void *lowerTile(void) { return lowerPaint; }

// Expand four binary16 channels together. A subnormal half is an exact
// multiple of 2^-24. Preserve signed zero and nonfinite exponent bits.
static inline v128_t expandHalf(const void *src) {
    v128_t h = wasm_u32x4_extend_low_u16x8(wasm_v128_load64_zero(src));
    v128_t ab = wasm_v128_and(h, wasm_i32x4_splat(0x7fff));
    v128_t norm = wasm_i32x4_add(wasm_i32x4_shl(ab, 13),
        wasm_v128_bitselect(wasm_i32x4_splat(0x70000000), wasm_i32x4_splat(0x38000000),
                           wasm_u32x4_ge(ab, wasm_i32x4_splat(0x7c00))));
    v128_t small = wasm_f32x4_mul(wasm_f32x4_convert_u32x4(ab), wasm_f32x4_splat(0x1p-24f));
    return wasm_v128_or(wasm_i32x4_shl(wasm_v128_and(h, wasm_i32x4_splat(0x8000)), 16),
                        wasm_v128_bitselect(small, norm, wasm_u32x4_lt(ab, wasm_i32x4_splat(1024))));
}

API(decodeFilm) int decodeFilm(void) {
    v128_t dye = wasm_i32x4_splat(0);
    float wet = 0, mass = 0, fixed = 0;
    for (int q = 0; q < N; q++) {
        const WashPixel *a = &mapped.film[q];
        Cell *c = &paint[q];
        c->w = a->water;
        c->m = a->mass;
        v128_t color = expandHalf(&a->rg);
        wasm_v128_store(&c->r, color);
        dye = wasm_v128_or(dye, color);
        c->bound = a->fixed;
        c->oil = a->height;
        wet = max(wet, c->w);
        mass = max(mass, c->m);
        fixed = min(fixed, c->bound);
    }
    return ((fixed < 0) << 3) | (wet > 0) | ((mass > 0 || wasm_v128_any_true(dye)) << 1) |
           ((wasm_f32x4_extract_lane(dye, 3) != 0) << 2);
}

API(encodePaste) void encodePaste(int hasLower, int body, int touched) {
    for (int q = 0; q < N; q++) {
        PastePixel *p = &mapped.paste[q];
        p->dye = (Color)wasm_v128_load(oils + 4*q);
        p->height = paint[q].oil;
        p->lower = hasLower ? (Color)wasm_v128_load(&lowerPaint[q][1]) : (Color){0};
        p->base = hasLower ? lowerPaint[q][0] : 0;
        p->code = (body ? finish[q] : 0) | (touched && stain[q] ? 65536 : 0);
        p->below = hasLower ? (unsigned)lowerPaint[q][5] : 0;
    }
}

API(decodePaste) int decodePaste(void) {
    unsigned flags = 0;
    float height = 0;
    for (int q = 0; q < N; q++) {
        const PastePixel *p = &mapped.paste[q];
        flags |= p->code;
        height = max(height, p->base);
        set(oils + 4*q, p->dye);
        finish[q] = (unsigned short)p->code;
        paint[q].oil = p->height;
        stain[q] = (p->code & 65536) ? p->base + 1 : 0;
        lowerPaint[q][0] = p->base;
        set(&lowerPaint[q][1], p->lower);
        lowerPaint[q][5] = (float)p->below;
    }
    return !!(flags & 131072) | ((height > 0) << 1);
}
