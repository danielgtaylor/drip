// Freestanding WebAssembly kernel. All distances are in paper pixels. One
// tick is 1/32 painting second, independent of the browser frame rate.
#include <wasm_simd128.h>
#define API(name) __attribute__((export_name(#name)))
typedef float Color __attribute__((vector_size(16)));
typedef struct {
    float w, m;
    float r, g, b, metal;
    float bound, oil;
} Cell;
typedef struct {
    float water, mass;
    float r, g, b, metal;
} Flux;
enum { N = 64 * 64, SIDE = 64, FIELD = 512 * 512 };
typedef unsigned long long FilmRow;
typedef struct {
    Cell cell[N];
    float damp[N];
    unsigned char traps[N];
    // Receipts for faces between tiles. Tiles are processed in reading
    // order, and only faces to the east and south are evaluated.
    Flux top[SIDE], left[SIDE];
    unsigned short connected[SIDE]; // uninterrupted wet or damp pixels, across tiles
    // One bit per pixel wet at the start of a gravity step. A freshly
    // wetted edge cannot conduct a second, longer jump on the same tick.
    FilmRow film[SIDE];
} Block;
static float relief[FIELD], basin[FIELD], mottling[FIELD], reflectance[8192];
static float wind[N * 2], summary[8 * 8 * 2], oils[N * 4];
static Block *slots[4096];
static unsigned flags[4096];
enum { PAD = 32, PITCH = SIDE + 2 * PAD };
static unsigned short finish[N];
static float patch[FIELD], border[PITCH * PITCH], stain[N], occlusion[N];
static float waterBorder[256], paperStain[N * 5];
static Color environment[128 * 128], diffuse[128 * 128];
static float conductance[FIELD];
static signed char reachShift[FIELD];
static Cell paint[N];
static unsigned pixels[N];
static inline float min(float a, float b) { return a < b ? a : b; }
static inline float max(float a, float b) { return a > b ? a : b; }
static inline float sat(float x) { return min(1, max(0, x)); }
static inline float absf(float x) { return __builtin_fabsf(x); }
static inline unsigned tex(int x, int y) { return (x & 511) + ((y & 511) << 9); }
static inline Color rgbm(const Cell *c) { return (Color)wasm_v128_load(&c->r); }
static inline Color dyes(const Flux *f) { return (Color)wasm_v128_load(&f->r); }
static inline void set(void *ptr, Color value) { wasm_v128_store(ptr, (v128_t)value); }
static inline Color scale(Color c, float k) { return c * (Color){k, k, k, k}; }

API(buffer) void *buffer(int n) {
    void *table[] = {relief, basin, mottling, reflectance, wind,   summary, oils,        paint,
                     pixels, slots, flags,    patch,       border, stain,   waterBorder, environment,
                     occlusion, finish, diffuse, paperStain};
    return table[n];
}
API(blockSize) unsigned blockSize(void) { return sizeof(Block); }
#include "transfer.h"

// These two fiber fields are independent of the sheet's absorption,
// tilt and diffusion controls. Build them once from the fixed paper maps.
API(fibers) void fibers(void) {
    for (int i = 0; i < FIELD; i++) {
        conductance[i] = 0.84f + 1.62f * patch[i] - 0.96f * basin[i];
        reachShift[i] = (int)(patch[i] * 3.5f + basin[i] * 2.4f);
    }
}

// Signed water and pigment flux per shared face. Water moves down a
// hydraulic gradient. As a film thins, pinning arrests the contact line
// and faster evaporation at that line draws suspended color into the rim.
static __attribute__((always_inline)) inline void face(const Cell *a, const Cell *b, Flux *ca, Flux *cb,
                                                       float drive, float spread, float terrain,
                                                       float oilSlope, int oily, unsigned h, unsigned j,
                                                       float tooth, float mobility, float edge) {
    float wa = a->w, wb = b->w;
    if (wa + wb < 0.00001f) return;
    float low = min(wa, wb), high = max(wa, wb);
    float pressure = (wa - wb) + terrain * min(0.16f, low * 0.8f);
    float grav = drive * sat((high - 0.16f) * 0.85f);
    // Bulk drainage already carries deep water. Limit the local push on
    // paper so an uphill pressure gradient can spread a backed-up lip.
    float sourceFilm = grav > 0 ? wa : wb;
    float push = grav * (oily ? sourceFilm : min(1.7f, sourceFilm));
    float flux = pressure * spread + push;
    float mobilityA = 1, mobilityB = 1;
    if (oily) {
        // A thin film retracts into drops on oily peaks. A deep pool
        // overtops the same ridges. The lip repels but never blocks water.
        float step = a->oil - b->oil;
        float driveOil = oilSlope + 0.42f * step;
        float onOil = sat(min(a->oil, b->oil) * 7);
        // A deep, connected pool levels its free surface, even over
        // combed oil. Only expose the fine texture and dewetting forces
        // as the film thins. Otherwise a level pool breaks into glitter.
        float submerged = onOil * sat((wa + wb - 0.74f) * 0.82f);
        float beading = pressure * spread * (1 - onOil * (0.60f + 0.52f * sat(1 - high * 0.58f))) +
                        sat(0.55f * high) * max(-0.18f, min(0.18f, driveOil));
        flux = push + (1 - submerged) * beading + submerged * (wa - wb + step) * 0.138f;
        // Compare free surface heights. A shallow wash cannot climb an
        // exposed ledge, but the water backing up behind it eventually can.
        if (flux * step < 0 && absf(step) > 0.35f) {
            float source = flux > 0 ? wa : wb;
            flux *= sat((source - absf(step) * 0.85f) * 2.2f);
        }
        if (low < 0.03f && high < 1.35f && absf(grav) < 0.1f) flux *= sat(low * 33.4f + high * 0.075f);
        if (a->oil > 0.025f) mobilityA = 1.34f;
        if (b->oil > 0.025f) mobilityB = 1.34f;
    }
    float from = flux > 0 ? wa : wb;
    float limit = from * (0.114f + (flux * drive > 0 ? absf(drive) * 0.31f : 0));
    flux = max(-limit, min(limit, flux));
    if (low < 0.065f && !oily) {
        unsigned dry = wa > wb ? j : h;
        // Fronts finger along connected low fibres. A coarse patch sets
        // the lobe, finer grain breaks its rim. A flooded film smooths out.
        float channel = 0.86f * patch[dry] + 0.42f * basin[dry];
        float resist = tooth * (0.32f * relief[dry] + channel);
        float invade = sat((high - 0.35f - resist) * 1.6f) * sat(0.62f - 1.18f * resist);
        flux *= max(low * 15.38f, invade);
    }
    ca->water -= flux;
    cb->water += flux;
    if (a->m + b->m < 1e-8f) return;

    // Counterflow in a connected wet film diffuses pigment even on a
    // level canvas. Only unbound color travels, including metallic flakes.
    // At the pinned boundary, replenishment in the surface film carries
    // particles faster than the depth-averaged water flux. As the wet
    // front recedes they stop diffusing back into the interior.
    float rim = oily ? 0 : sat(1 - low * 1.55f) * sat(low * 27);
    float D = mobility * (0.038f + 0.043f * sat(low - 0.18f) * (1 - oily)) * min(1, low * 4) *
              (1 - min(0.91f, 0.52f * edge) * rim);
    if (oily) {
        // Two wet cells on either side of a tall knife edge may have no
        // common water column. Pigment can spill down the step with the
        // falling film, but diffuses up it only once the films connect.
        float overlap = min(a->oil + wa, b->oil + wb) - max(a->oil, b->oil);
        D *= (0.15f + 0.85f * sat(low * 0.97f)) * sat(overlap * 4);
    }
    float adv = absf(flux) / (from + 0.0001f);
    if (rim > 0 && flux * pressure > 0) adv += edge * rim * 0.80f * max(0, absf(pressure) - 0.012f);
    float outA = min(0.115f + max(0, drive) * 0.31f, (D + (flux > 0 ? adv : 0)) * mobilityA);
    float outB = min(0.115f + max(0, -drive) * 0.31f, (D + (flux < 0 ? adv : 0)) * mobilityB);
    float left = outA * max(0, a->m - a->bound);
    float right = outB * max(0, b->m - b->bound);
    float mass = left - right;
    Color dye = scale(rgbm(a), left / max(a->m, 1e-12f)) - scale(rgbm(b), right / max(b->m, 1e-12f));
    ca->mass -= mass;
    cb->mass += mass;
    set(&ca->r, dyes(ca) - dye);
    set(&cb->r, dyes(cb) + dye);
}

static __attribute__((always_inline)) inline void exchange(int raised, Cell *a, Cell *b, Flux *ca, Flux *cb,
                                                           float drive, float spread, unsigned h,
                                                           unsigned j, float tooth, float mobility,
                                                           float edge) {
    if (a->w + b->w == 0 || a->bound < 0 || b->bound < 0) return;
    int oil = raised && a->oil + b->oil > 0.025f;
    float terrain = (relief[h] - relief[j]) * tooth;
    float slope = oil ? 0.20f * (basin[h] - basin[j]) + 0.018f * terrain : 0;
    face(a, b, ca, cb, drive, spread, terrain, slope, oil, h, j, tooth, mobility, edge);
}

// Dispersion inside a connected wet film is much faster than wicking
// across its contact line. Exchange unbound pigment with an earlier
// sample along the current sweep. The path length resets on dry paper
// and on oil. Alternating distances prevent a lattice of repeated marks.
static inline Cell *at(int x, int y, int cols) {
    Block *b = slots[(y >> 6) * cols + (x >> 6)];
    return b ? b->cell + ((y & 63) << 6) + (x & 63) : 0;
}

static inline void bloom(Cell *a, Cell *b, float dampA, float dampB, float strength, float edge, int moving, float channel) {
    float low = min(a->w, b->w);
    float difference = a->w - b->w;
    float left, right;
    if (moving) {
        // Downhill transport moves the water. Exchange just the suspended
        // fraction here, fading to zero before either end of the path dries.
        if (low < 0.10f || a->m + b->m < 1e-7f) return;
        left = right = strength * sat((low - 0.1f) * 2.3f);
    } else if (low > 1.08f) {
        // Completely flooded paper. Equalize the film and diffuse the
        // color, with a slight outward bias along the pressure gradient.
        float water = strength * 0.28f * difference;
        a->w -= water;
        b->w += water;
        if (a->m + b->m < 1e-7f) return;
        float drift = strength * max(-0.32f, min(0.32f, difference * 0.087f));
        left = strength + drift;
        right = strength - drift;
    } else {
        // A film can still feed a backrun through damp fibers after the
        // surface sheen has disappeared. Dry gaps break the path in solve().
        float high = max(a->w, b->w);
        if (high < 0.045f) return;
        float damp = sat(((difference > 0 ? dampB : dampA) - 0.18f) * 1.8f);
        float path = max(sat(low * 1.3f), damp * 0.72f);
        float pulse = sat((absf(difference) - 0.045f) * 1.35f) * sat(1.15f - low);
        // When fresh water meets a partially dried stain, local suction
        // drives lobes out into damp paper. Limit the pressure impulse so
        // neither the liquid nor its pigment can overdraw the source.
        float suction = damp * sat(absf(difference) * 4) * sat(1 - 2 * low);
        float flow = 0.28f + 0.22f * pulse + suction * (0.38f + 1.28f * channel);
        float water = strength * path * min(1.16f, max(0.045f, flow)) * difference;
        a->w -= water;
        b->w += water;
        if (a->m + b->m < 1e-7f) return;
        // Only arrival of fresh liquid can lift a stain. Carry the mobile
        // fraction outward, then let diffusion resume as pressure falls.
        if (low < 0.22f) {
            float lift = (1.98f - 9 * low) * damp * water * (1 + 0.32f * suction);
            if (difference > 0) b->bound *= 1 - sat(lift);
            else a->bound *= 1 - sat(-lift);
        }
        float carry = water * (1 + (0.8f + 0.9f * edge) * pulse) / (high + 0.035f);
        float mix = strength * sat((low - 0.1f) * 1.04f) * (1 - 0.86f * pulse);
        left = min(0.94f, mix + max(0, carry));
        right = min(0.94f, mix - min(0, carry));
    }
    left *= max(0, a->m - a->bound);
    right *= max(0, b->m - b->bound);
    Color dye = scale(rgbm(a), left / max(a->m, 1e-12f)) - scale(rgbm(b), right / max(b->m, 1e-12f));
    a->m += right - left;
    b->m += left - right;
    set(&a->r, rgbm(a) - dye);
    set(&b->r, rgbm(b) + dye);
}

// A contact line pins to a step, but a convex crown between two
// oil-filled grooves sheds dilute color in both directions. Concentrated
// paint leaves more behind, even at the same film depth. This returns
// a floor on bound mass, never new pigment. The dryer uses it too.
API(pinOil) float pinOil(float left, float height, float right, float mass, float film, unsigned h) {
    float a = height - left, b = height - right;
    float lip = sat((max(absf(a), absf(b)) - 0.14f) * 1.6f);
    if (lip > 0 && a + b > 0.1f && min(left, right) > 0.025f) {
        float crown = sat((a + b - 0.1f) * 1.25f);
        float solids = sat(mass / (film + 0.32f));
        lip *= 1 - crown * (0.96f - 0.65f * solids * solids);
    }
    float grip = (0.012f + 0.52f * lip) * (1 + 0.32f * patch[h] - 0.14f * basin[h]);
    if (film > 1.35f) grip /= 1 + (film - 1.35f) * 0.58f;
    return min(mass, 1.35f) * sat(grip);
}

static inline v128_t water4(const Cell *a) {
    return wasm_f32x4_make(a[0].w, a[1].w, a[2].w, a[3].w);
}

// One rolling row of fluxes per tile. No full-size scratch textures,
// neighbor lookups in JS, or order-dependent in-place advection.
static __attribute__((always_inline)) inline int
solve(int axis, int raised, Block *block, Block *right, Block *below, int x0, int y0, int width, int height,
      float gx, float gy, float absorb, float spread, float tooth, int blowing, int granulating, int phase,
      int cols, float diffusion, float mobility, float edge, float drying) {
    diffusion *= mobility;

    // Once gravity dominates, sample fewer, longer connected paths.
    // The paper noise chooses different sites on each axis without
    // imprinting a regular raster. Keep this in sync with flow.wgsl.
    int moving = gx * gx + gy * gy > 0.0027f;
    int distance = moving ? 13 : phase < 2 ? 6 : 9;
    __builtin_memset(summary, 0, sizeof(summary));
    unsigned active = 0;
    FilmRow rows = 0, columns = 0;
    for (int y = 0; y < height; y++) {
        Flux incoming = block->left[y];
        int run = block->connected[y];
        FilmRow filmRow = 0;
        for (int x = 0; x < width; x++) {
            int i = y * 64 + x;
            Cell *c = &block->cell[i];
            Flux *above = &block->top[x];
            // Include the next face and incoming flux before skipping
            // dry cells. A dry gap must break every connected bloom path.
            if (!blowing && !c->w && x + 4 < width &&
                !wasm_v128_any_true(wasm_v128_or(water4(c), wasm_v128_load(block->damp + i)))) {
                if (axis) {
                    if (y + 1 < height && !wasm_v128_any_true(water4(c + SIDE)) &&
                        !wasm_v128_any_true(wasm_v128_or(
                            wasm_v128_or(wasm_v128_load64_zero(above), wasm_v128_load64_zero(above+1)),
                            wasm_v128_or(wasm_v128_load64_zero(above+2), wasm_v128_load64_zero(above+3))))) {
                        __builtin_memset(above, 0, 4 * sizeof(Flux));
                        __builtin_memset(block->connected + x, 0, 4 * sizeof(unsigned short));
                        x += 3;
                        continue;
                    }
                } else if (!c[4].w && !incoming.water && !incoming.mass) {
                    incoming = (Flux){0};
                    run = 0;
                    x += 3;
                    continue;
                }
            }
            // Alternate coordinate directions. Each face integrates two
            // ticks of capillary transport, evaporation still runs every tick.
            if (axis) incoming = *above;
            Flux outgoing = {0};
            float w = c->w, total = c->m;
            float vx = gx, vy = gy;
            if (blowing) {
                vx += wind[2 * i];
                vy += wind[2 * i + 1];
                float norm = max(1, (absf(vx) + absf(vy)) / 0.42f);
                vx /= norm;
                vy /= norm;
                wind[2 * i] *= 0.91f;
                wind[2 * i + 1] *= 0.91f;
                if (absf(wind[2 * i]) + absf(wind[2 * i + 1]) > 0.005f) active |= 32;
            }
            unsigned h = tex(x + x0, y + y0);
            Cell *e = x < 63 ? c + 1 : right ? right->cell + y * 64 : 0;
            Cell *s = y < 63 ? c + 64 : below ? below->cell + x : 0;
            if (!axis && e && (x + 1 < width || right))
                exchange(raised, c, e, &incoming, &outgoing, vx, spread, h, tex(x + x0 + 1, y + y0), tooth,
                         mobility, edge);
            if (axis && s && (y + 1 < height || below))
                exchange(raised, c, s, &incoming, &outgoing, vy, spread, h, tex(x + x0, y + y0 + 1), tooth,
                         mobility, edge);
            if (w > 0 || incoming.water != 0 || incoming.mass != 0) {
                active |= 128;
                rows |= 1ULL << y;
                columns |= 1ULL << x;
                incoming.water *= 2;
                float film = max(0, w + incoming.water);
                float mass = max(0, total + 2 * incoming.mass);
                int oil = raised && c->oil > 0.025f;
                float damp = block->damp[i];
                float thin = sat(1 - film * 3.25f);
                float hollow = sat(0.48f - relief[h] * tooth * 0.54f);
                // Dry paper wicks quickly at first. Once saturated the
                // wash levels, then the exposed film and fibers dry in turn.
                float wick = oil ? 0
                                 : min(film, absorb * (1 - damp) * (0.008f - 0.003f * thin) *
                                                 (0.8f + 0.4f * hollow));
                damp = sat(damp + wick * 3.8f - 0.006f * absorb * drying);
                block->damp[i] = damp;
                float evap = oil ? 0.008f + 0.005f * film + 0.006f * thin : 0.0034f + thin * thin * 0.0024f;
                float remain = max(0, film - wick - evap * drying);
                float bound = c->bound;
                if (incoming.water > 0.0f && w < 0.14f)
                    bound *= 1 - sat(incoming.water * (oil ? 1.2f : 0.58f + 0.55f * damp));
                if (oil && mass > bound) {
                    // Read the immutable height across this sweep. No
                    // extra channels in the common paper-only flux.
                    const Cell *prev = axis ? (y ? c - SIDE : y0 ? at(x0 + x, y0 - 1, cols) : 0)
                                            : (x ? c - 1 : x0 ? at(x0 - 1, y0 + y, cols) : 0);
                    const Cell *next = axis ? (y + 1 < height || below ? s : 0)
                                            : (x + 1 < width || right ? e : 0);
                    bound = max(bound, pinOil(prev ? prev->oil : c->oil, c->oil,
                                              next ? next->oil : c->oil, mass, film, h));
                }
                // Coarse particles are caught by the same clusters during drying
                // that trapped the first pigment on contact with the brush.
                float catchment = granulating ? block->traps[i] * (1.f / 255) : 0;
                float settle = oil ? 0.0002f
                                   : absorb * (0.00025f + 0.0009f * hollow * hollow * hollow +
                                               0.0072f * catchment + 0.013f * edge * thin * thin * thin);
                bound += (mass - bound) * sat((settle + 0.16f * wick) / (film + 0.045f));
                if (remain < 0.0001f) {
                    remain = 0;
                    bound = mass;
                }
                c->w = remain;
                c->bound = min(mass, bound);
                c->m = mass;
                set(&c->r, rgbm(c) + scale(dyes(&incoming), 2));
                if (remain > 0 || damp > 0) active |= 16;
                if (c->metal > 0) active |= 64;
                if (remain > 0.29f) active |= 256;
                if (remain > 0 && (gx != 0 || gy != 0)) {
                    filmRow |= (FilmRow)(w >= 0.015f && remain >= 0.015f) << x;
                    int k = ((y >> 3) * 8 + (x >> 3)) * 2;
                    summary[k] += remain;
                    summary[k + 1] += mass - bound;
                }
            } else if (block->damp[i] > 0) {
                // With no surface film or incoming flux, the pigment is
                // fixed and only the moisture in the paper evaporates.
                float damp = max(0, block->damp[i] - 0.006f * absorb * drying);
                block->damp[i] = damp;
                c->bound = total;
                active |= 128;
                if (damp > 0) active |= 16;
                rows |= 1ULL << y;
                columns |= 1ULL << x;
            }
            if (diffusion > 0) {
                if (axis) run = block->connected[x];
                int connected = (c->w > 0.12f || block->damp[i] > 0.2f) && (!raised || c->oil < 0.025f);
                run = connected ? run + 1 : 0;
                int reach = distance + reachShift[h];
                if (reach < 3) reach = 3;
                if (run > reach && (!moving || (axis ? -mottling[h] : mottling[h]) > 0.36f)) {
                    Block *previous = block;
                    int stride = axis ? SIDE : 1;
                    int j = i - stride * reach;
                    int key = 0;
                    if ((axis ? y : x) < reach) {
                        key = (y0 >> 6) * cols + (x0 >> 6) - (axis ? cols : 1);
                        previous = slots[key];
                        j += stride * SIDE;
                    }
                    Cell *other = &previous->cell[j];
                    if (c->w + other->w > 0) {
                        float mixing = min(0.38f, max(0, diffusion * conductance[h]));
                        bloom(c, other, block->damp[i], previous->damp[j], mixing, edge, moving,
                              tooth * (patch[h] - 0.42f * relief[h]));
                        if (c->metal > 0) active |= 64;
                        if (other->metal > 0 && previous != block) flags[key] |= 64;
                    }
                }
                if (axis) block->connected[x] = run;
            }
            if (axis)
                *above = outgoing;
            else
                incoming = outgoing;
        }
        block->film[y] = filmRow;
        if (!axis && right) {
            right->left[y] = incoming;
            right->connected[y] = run;
        }
    }
    if (axis && below) {
        __builtin_memcpy(below->top, block->top, sizeof(block->top));
        __builtin_memcpy(below->connected, block->connected, sizeof(block->connected));
    }
    // The four high nibbles are the unchanged margins, in groups of
    // four pixels. Include cells drying on this tick and first contact
    // from the previous tile. A zero rectangle code means full redraw.
    if (rows) {
        // Include damp edges. A later tile can feed them during bloom.
        active |= (columns & 1) | ((rows & 1) << 1) | ((columns >> 63) << 2) | ((rows >> 63) << 3);
        active |= (unsigned)(__builtin_ctzll(columns) >> 2) << 16;
        active |= (unsigned)(__builtin_ctzll(rows) >> 2) << 20;
        active |= (unsigned)(__builtin_clzll(columns) >> 2) << 24;
        active |= (unsigned)(__builtin_clzll(rows) >> 2) << 28;
    }
    return active;
}

// Specialize the common gravity sweep. The paper-only path can
// omit oil, wind and the per-pixel axis branch.
API(flow)
int flow(Block *block, Block *right, Block *below, int x0, int y0, int width, int height, float gx,
         float gy, float absorb, float spread, float tooth, int blowing, int granulating, int phase,
         int cols, float diffusion, float mobility, float edge, float drying, int raised) {
    if (!blowing && !raised && gx == 0 && gy == 0) {
        if (phase & 1)
            return solve(1, 0, block, right, below, x0, y0, width, height, 0, 0, absorb, spread, tooth, 0,
                         granulating, phase, cols, diffusion, mobility, edge, drying);
        return solve(0, 0, block, right, below, x0, y0, width, height, 0, 0, absorb, spread, tooth, 0,
                     granulating, phase, cols, diffusion, mobility, edge, drying);
    }
    // Level washes over impasto also benefit from constant gravity and
    // axis. Avoid populating drip summaries at zero tilt.
    if (!blowing && gx == 0 && gy == 0) {
        if (phase & 1)
            return solve(1, 1, block, right, below, x0, y0, width, height, 0, 0, absorb, spread, tooth, 0,
                         granulating, phase, cols, diffusion, mobility, edge, drying);
        return solve(0, 1, block, right, below, x0, y0, width, height, 0, 0, absorb, spread, tooth, 0,
                     granulating, phase, cols, diffusion, mobility, edge, drying);
    }
    if (!blowing && !raised) {
        if (phase & 1)
            return solve(1, 0, block, right, below, x0, y0, width, height, gx, gy, absorb, spread, tooth, 0,
                         granulating, phase, cols, diffusion, mobility, edge, drying);
        return solve(0, 0, block, right, below, x0, y0, width, height, gx, gy, absorb, spread, tooth, 0,
                     granulating, phase, cols, diffusion, mobility, edge, drying);
    }
    if (!blowing) {
        if (phase & 1)
            return solve(1, 1, block, right, below, x0, y0, width, height, gx, gy, absorb, spread, tooth, 0,
                         granulating, phase, cols, diffusion, mobility, edge, drying);
        return solve(0, 1, block, right, below, x0, y0, width, height, gx, gy, absorb, spread, tooth, 0,
                     granulating, phase, cols, diffusion, mobility, edge, drying);
    }
    return solve(phase & 1, raised, block, right, below, x0, y0, width, height, gx, gy, absorb, spread,
                 tooth, blowing, granulating, phase, cols, diffusion, mobility, edge, drying);
}

// Bulk advection in a connected wet film. The destination is downhill,
// so traversing both the tiles and their pixels downstream first gives
// each parcel exactly one move without a second full-size paint buffer.
// A dry contact line stops the long step. Local face flux still wets it.
static inline float sampleWater(int x, int y, int cols, int width, int height) {
    if ((unsigned)x >= (unsigned)width || (unsigned)y >= (unsigned)height) return 0;
    Cell *c = at(x, y, cols);
    return c ? c->w : 0;
}

static inline float capacity(float source, float destination) {
    if (destination < 0.025f) return 0;
    // A deepening meniscus gradually backs the film up into the wash.
    float room = sat(1.22f + 0.12f * source - 0.33f * destination);
    return sat(1.35f * destination) * room * room;
}

// Interpolate a diagonal move from one source state. Both destinations
// receive the same concentration, independent of which side is first.
static inline void drainTo(Cell *a, Cell *b, float main, Cell *branch, float side) {
    float f = main * capacity(a->w, b->w);
    float g = branch ? side * capacity(a->w, branch->w) : 0;
    float loose = max(0, a->m - a->bound);
    Color dye = scale(rgbm(a), loose / max(a->m, 1e-12f));
    b->w += a->w * f;
    b->m += loose * f;
    set(&b->r, rgbm(b) + scale(dye, f));
    if (branch) {
        branch->w += a->w * g;
        branch->m += loose * g;
        set(&branch->r, rgbm(branch) + scale(dye, g));
    }
    a->w -= a->w * (f + g);
    a->m -= loose * (f + g);
    set(&a->r, rgbm(a) - scale(dye, f + g));
}

// The tile shares the same gravity direction. Rasterize each possible
// path once, including the extra pixel of sideways motion at a bend.
typedef struct {
    int dx, dy, count;
    int x[6], y[6], offset[6];
    int row;
    FilmRow mask;
} Path;

static Path path(int dx, int dy) {
    int n = max(absf(dx), absf(dy));
    Path p;
    p.dx = dx;
    p.dy = dy;
    p.count = n;
    p.row = -1;
    for (int i = 0; i < n; i++) {
        p.x[i] = (dx * (i + 1) + (dx > 0 ? n / 2 : -n / 2)) / n;
        p.y[i] = (dy * (i + 1) + (dy > 0 ? n / 2 : -n / 2)) / n;
        p.offset[i] = p.y[i] * 64 + p.x[i];
    }
    return p;
}

static inline FilmRow filmRow(int col, int y, int cols) {
    if ((unsigned)col >= (unsigned)cols) return 0;
    Block *block = slots[(y >> 6) * cols + col];
    return block ? block->film[y & 63] : 0;
}

// Test all 64 possible launch sites at once. Shift each intermediate
// row back to the source, carrying the edge bits across tile boundaries.
static inline FilmRow corridor(int col, int y, const Path *p, int cols, int height) {
    if ((unsigned)(y + p->dy) >= (unsigned)height) return 0;
    FilmRow mask = ~0ULL;
    if (!p->dx) {
        for (int i = 0; i < p->count; i++) mask &= filmRow(col, y + p->y[i], cols);
        return mask;
    }
    for (int i = 0; i < p->count && mask; i++) {
        int u = p->x[i], v = y + p->y[i];
        FilmRow row = filmRow(col, v, cols);
        if (u > 0) row = (row >> u) | (filmRow(col + 1, v, cols) << (64 - u));
        if (u < 0) row = (row << -u) | (filmRow(col - 1, v, cols) >> (64 + u));
        mask &= row;
    }
    return mask;
}

// Most rows need neither a side spill nor a capillary detour.
static inline FilmRow optionalCorridor(int col, int y, Path *p, int cols, int height) {
    if (p->row != y) {
        p->mask = corridor(col, y, p, cols, height);
        p->row = y;
    }
    return p->mask;
}

// Limit long downhill moves to the available head over the highest
// intervening crest, including across a tile seam. Otherwise a submerged
// destination could draw water straight through an exposed knife edge.
static inline float passage(Cell *src, int x, int y, const Path *p, int cols) {
    float peak = 0;
    if ((unsigned)((x & 63) + p->dx) < 64 && (unsigned)((y & 63) + p->dy) < 64) {
        for (int i = 0; i < p->count; i++) peak = max(peak, src[p->offset[i]].oil);
    } else {
        for (int i = 0; i < p->count; i++) peak = max(peak, at(x + p->x[i], y + p->y[i], cols)->oil);
    }
    return sat(1 + (src->oil - peak) / max(0.01f, src->w));
}

static __attribute__((always_inline)) inline void
advect(Block *block, int cols, int width, int height, int x0, int y0, int dx, int dy, int axisX,
       int axisY, float blend, float pull, float tooth, int raised, int lean) {
    int w = min(64, width - x0), h = min(64, height - y0);
    int sx = dy * lean, sy = -dx * lean;
    int padX = 2 * absf(dy), padY = 2 * absf(dx);
    int bendX = (dy < 0) - (dy > 0), bendY = (dx > 0) - (dx < 0);
    Path forward = path(dx, dy), sideways = path(sx, sy);
    Path left = path(dx + (blend ? axisX : bendX), dy + (blend ? axisY : bendY));
    Path right = path(dx - bendX, dy - bendY);
    for (int j = 0; j < h; j++) {
        int y = (dy > 0 || axisY > 0) ? h - 1 - j : j;
        FilmRow wet = block->film[y];
        if (!wet) continue;
        FilmRow primary = wet & corridor(x0 >> 6, y0 + y, &forward, cols, height);
        FilmRow secondary = blend ? wet & corridor(x0 >> 6, y0 + y, &left, cols, height) : 0;
        int inside = (unsigned)(y + dy - padY) < (unsigned)(64 - 2 * padY);
        for (int i = 0; i < w; i++) {
            int x = (dx > 0 || axisX > 0) ? w - 1 - i : i;
            Cell *c = &block->cell[y * 64 + x];
            if (c->w < 0.29f) continue;
            FilmRow bit = 1ULL << x;
            // The thick rim levels along the lip as well as downhill.
            // Alternate sides and only check rows with backed-up water.
            if (c->w > 2.8f && (bit & wet & optionalCorridor(x0 >> 6, y0 + y, &sideways, cols, height))) {
                int a = x + x0 + sx, b = y + y0 + sy;
                Cell *other = at(a, b, cols);
                float head = c->w - other->w;
                if (raised) head += c->oil - other->oil;
                if (head > 0.1f) {
                    float share = min(0.5f, 0.5f * head / c->w);
                    if (raised) share *= passage(c, x + x0, y + y0, &sideways, cols);
                    drainTo(c, other, share, 0, 0);
                    if (c->metal > 0) flags[(b >> 6) * cols + (a >> 6)] |= 64;
                }
            }
            if (!((primary | secondary) & bit)) continue;
            int u = x0 + x + dx, v = y0 + y + dy;
            unsigned t = tex(x + x0, y + y0);
            float drag = 0.22f + tooth * (0.28f * relief[t] + 0.49f * patch[t]);
            float q =
                min(0.73f, pull * sat((c->w - drag) * 0.72f) * (1 - 0.43f * basin[t] - 0.63f * patch[t]));
            if (q <= 0) continue;
            // Bulk motion needs wet shoulders downstream. At a narrow
            // outlet capillary transport and the stream carry the flow.
            int side = 2 * (dy - dx * 64);
            Cell *target;
            float shoulders;
            if (inside && (unsigned)(x + dx - padX) < (unsigned)(64 - 2 * padX)) {
                target = c + dx + dy * 64;
                shoulders = min(target[side].w, target[-side].w);
            } else {
                target = at(u, v, cols);
                shoulders = min(sampleWater(u + dy * 2, v - dx * 2, cols, width, height),
                                sampleWater(u - dy * 2, v + dx * 2, cols, width, height));
            }
            q *= 0.25f + 0.75f * sat(1.6f * shoulders);
            // Capillary paths bend around paper highs, even when the
            // canvas is tilted exactly along one of its axes.
            float sideFlow = secondary & bit ? blend : 0;
            Path *branch = &left;
            if (blend == 0 && shoulders > 0.09f && absf(patch[t]) > 0.38f) {
                float slope = (patch[tex(u + dy, v - dx)] - patch[tex(u - dy, v + dx)]) * tooth;
                if (absf(slope) > 0.33f) {
                    if (slope < 0) branch = &right;
                    if (optionalCorridor(x0 >> 6, y0 + y, branch, cols, height) & bit)
                        sideFlow = min(0.54f, absf(slope) * 0.72f);
                }
            }
            float f = sideFlow * q;
            Cell *other = 0;
            if (f > 0) {
                int a = x0 + x + branch->dx, b = y0 + y + branch->dy;
                if (raised) f *= passage(c, x + x0, y + y0, branch, cols);
                other = at(a, b, cols);
                if (c->metal > 0) flags[(b >> 6) * cols + (a >> 6)] |= 64;
                q -= f;
            }
            if (!(primary & bit)) {
                if (other) drainTo(c, other, f, 0, 0);
                continue;
            }
            if (raised) q *= passage(c, x + x0, y + y0, &forward, cols);
            drainTo(c, target, q, other, f);
            if (c->metal > 0) flags[(v >> 6) * cols + (u >> 6)] |= 64;
        }
    }
}

API(drain)
void drain(Block *block, int cols, int width, int height, int x0, int y0, int dx, int dy, int axisX,
           int axisY, float blend, float pull, float tooth, int raised, int lean) {
    if (!raised && !dx && !blend)
        return advect(block, cols, width, height, x0, y0, 0, dy, 0, 0, 0, pull, tooth, 0, lean);
    if (!raised)
        return advect(block, cols, width, height, x0, y0, dx, dy, axisX, axisY, blend, pull, tooth, 0, lean);
    advect(block, cols, width, height, x0, y0, dx, dy, axisX, axisY, blend, pull, tooth, 1, lean);
}

// The advancing drop samples a fan of short paths across the same height
// field used for shading. Integrate the interfering relief over the centre
// and shoulders. A narrow exposed peak parts the film. A continuous bank
// can redirect the whole stream. Static oil never enters the color flux.
static inline Cell *contact(float x, float y, int cols, int width, int height) {
    if (x < 0 || y < 0 || x >= width || y >= height) return 0;
    return at((int)x, (int)y, cols);
}

static float route(int cols, int width, int height, float x, float y, float *dx, float *dy, float gx,
                   float gy, float radius, float supply) {
    const float bearings[][2] = {{1, 0},          {0.97f, 0.243f},  {0.894f, 0.447f},
                                 {0.78f, 0.626f}, {0.625f, 0.781f}, {0.44f, 0.898f},
                                 {0.24f, 0.971f}, {0, 1},           {-0.14f, 0.99f}};
    float speed = __builtin_sqrtf(*dx * *dx + *dy * *dy);
    if (speed < 0.01f) return 0;
    float span = min(4.5f, radius * 0.57f);
    float bank = 0, water = 0;
    for (int i = -1; i <= 1; i++) {
        Cell *p = contact(x - gy * i * span, y + gx * i * span, cols, width, height);
        if (!p) continue;
        bank += p->oil * (i ? 0.25f : 0.5f);
        water += p->w * (i ? 0.25f : 0.5f);
    }
    float head = bank + max(0.38f + 0.115f * __builtin_sqrtf(supply), min(6, water * 0.49f));
    float best = -100, bx = 0, by = 0, turned = 0;
    int distance = (int)(speed + span + 3);
    for (int i = 0; i < 17; i++) {
        float down = bearings[(i + 1) / 2][0];
        float lateral = bearings[(i + 1) / 2][1] * (i & 1 ? 1 : -1);
        float u = gx * down - gy * lateral, v = gy * down + gx * lateral;
        float crest = 0, drag = 0;
        for (int d = 1; d <= distance; d++) {
            float a = x + d * u, b = y + d * v;
            float high = 0;
            for (int j = -1; j <= 1; j++) {
                Cell *c = contact(a - j * v * span, b + j * u * span, cols, width, height);
                if (!c) continue;
                high += (c->bound < 0 ? 32 : c->oil) * (j ? 0.2f : 0.6f);
            }
            float influence = 1.1f - 0.38f * d / distance;
            crest = max(crest, high * influence);
            drag += high;
        }
        if (!i && crest < 0.02f && bank < 0.02f) return head;
        float forward = (u * *dx + v * *dy) / speed;
        float obstacle = max(0, crest - head * 0.86f);
        float score = 0.73f * down + 0.38f * forward - 1.12f * obstacle - 0.15f * drag / distance;
        if (score > best) {
            best = score;
            // Pool against a wall. As the head builds the film can cross.
            float slip = max(0.17f, 0.7f * down + 0.3f) / (1 + obstacle);
            turned = 1 - down;
            bx = u * speed * slip;
            by = v * speed * slip;
        }
    }
    if (turned == 0 && head > bank + 0.5f && best > 1.01f) return head;
    *dx = max(-x, min(width - 0.01f - x, bx));
    *dy = max(-y, min(height - 0.01f - y, by));
    return head;
}

// Avoid stirring the whole catchment into a single color. Preserve a
// transverse split through bends, including pigment picked up at the tip.
typedef struct {
    float water, mass, grains;
    Color dye;
} Parcel;
static inline void entrain(Parcel *p, Parcel *side, Cell *c, float take, float across, int a, int b,
                           int cols) {
    float ink = max(0, c->m - c->bound) * (take / c->w);
    Color dye = scale(rgbm(c), ink / max(1e-12f, c->m));
    c->w -= take;
    c->m -= ink;
    set(&c->r, rgbm(c) - dye);
    p->water += take;
    p->mass += ink;
    p->dye += dye;
    Block *block = slots[(b >> 6) * cols + (a >> 6)];
    p->grains += ink * block->traps[c - block->cell];
    float f = sat(0.5f + across * 1.35f);
    side->water += f * take;
    side->mass += f * ink;
    side->dye += scale(dye, f);
}

// A moving head carries a rounded bead in addition to the thinner film
// it lays down. Use the same profile to lift the old bead on the next
// tick so it doesn't leave a row of circular stamps behind it.
static inline float bead(float u, float v, float radius) {
    float inset = 1.28f * radius - __builtin_sqrtf(u * u + v * v);
    return sat(inset + 0.5f) * (0.72f + sat(inset / radius));
}

// A pinned lip drains through a narrow outlet. Integrate excess film in a
// tapered catchment behind the lip, leaving a stain and a wet paper bed.
// Each tick supplies the new length of channel, preserving both the mass
// and the changing tint of the liquid coming from the wash.
API(stream)
float stream(int cols, int width, int height, float sx, float sy, float span, float nx, float ny, float x,
             float y, float dx, float dy, float startRadius, float rate, float absorb, float gx, float gy,
             float supply, int raised, float size) {
    float head = raised ? route(cols, width, height, x, y, &dx, &dy, gx, gy, startRadius, supply) : 0;
    summary[1] = dx;
    summary[2] = dy;
    float length = __builtin_sqrtf(dx * dx + dy * dy);
    if (length < 0.01f) return 0;
    float tx = dx / length, ty = dy / length;
    if (raised) rate *= 0.55f + 0.45f * sat(gx * tx + gy * ty);
    Parcel total = {0}, side = {0};
    Cell *returnTo = 0;
    float reach = 1.75f * span;
    int x0 = max(0, (int)(sx - reach)), x1 = min(width, (int)(sx + reach + 1));
    int y0 = max(0, (int)(sy - reach)), y1 = min(height, (int)(sy + reach + 1));
    for (int b = y0; b < y1; b++)
        for (int a = x0; a < x1; a++) {
            float u = (a + 0.5f - sx) / span, v = (b + 0.5f - sy) / span;
            float across = u * ny - v * nx, along = u * nx + v * ny;
            float t = along + 0.37f;
            float converge = 1.08f - 0.28f * t;
            float f = sat(1.32f - (0.91f * across * across) / (converge * converge) - 0.97f * t * t);
            f *= 1 - 0.31f * patch[tex(a, b)] - 0.15f * basin[tex(a, b)];
            if (f <= 0) continue;
            Cell *c = at(a, b, cols);
            if (!c || c->w < 0.12f) continue;
            float bed = c->oil > 0.025f ? 0.08f : absorb * (0.24f + 0.09f * relief[tex(a, b)]);
            float take = max(0, c->w - bed) * rate * f;
            if (take <= 0) continue;
            returnTo = c;
            entrain(&total, &side, c, take, across, a, b, cols);
        }
    if (total.water <= 0) return 0;
    // Part of the bead at the old tip travels with the advancing
    // contact line. Leave the thinner trail and its stain behind.
    float feed = total.water;
    if (length > 1 && startRadius < 9 && supply > 4) {
        int d = (int)(startRadius * 1.28f) + 1;
        for (int b = max(0, (int)y - d); b <= min(height - 1, (int)y + d); b++)
            for (int a = max(0, (int)x - d); a <= min(width - 1, (int)x + d); a++) {
                float u = a + 0.5f - x, v = b + 0.5f - y;
                float cap = bead(u, v, startRadius);
                if (cap <= 0) continue;
                Cell *c = at(a, b, cols);
                if (!c || c->w <= 0.04f) continue;
                float trail = sat(0.5f - (u * tx + v * ty) / (1.4f * startRadius)) *
                              sat(startRadius - absf(u * ty - v * tx) + 0.5f);
                float take = (c->w - 0.04f) * cap / (cap + trail);
                entrain(&total, &side, c, take, (u * ty - v * tx) / startRadius, a, b, cols);
            }
    }
    float grade = total.grains / max(total.mass, 1e-8f);
    // A new stream spreads into an already wet wash. On dry paper a
    // smaller contact area keeps a saturated core and a tapered shoulder.
    float damp = 0;
    for (int side = -1; side <= 1; side += 2) {
        int cx = min(width - 1, max(0, x + dx + tx * 5 - ty * side * 16)),
            cy = min(height - 1, max(0, y + dy + ty * 5 + tx * side * 16));
        Cell *contact = at(cx, cy, cols);
        if (contact) damp += 0.5f * sat((contact->w - 0.06f) * 1.8f);
    }
    float widthScale = 0.94f + 0.32f * patch[tex((int)sx, (int)sy)] + 0.14f * patch[tex((int)x, (int)y)];
    float core = 0.82f * widthScale * __builtin_sqrtf(feed / max(length, 3)) + 0.79f;
    float radius = max(1.1f, min(30, size * min(7.5f, max(1.65f, core)) * (1 + 2.18f * damp)));
    // The advancing head broadens on wet paper. A dry fiber bed leaves
    // a narrower, tapering neck as the reservoir feeding the bead empties.
    float neck = 1 - (1 - damp) * (0.16f + 0.24f * sat(1 - feed / 37));
    float r0 = startRadius;
    float pad = max(r0, radius * 1.28f) + 2;
    x0 = max(0, (int)(min(x, x + dx) - pad));
    x1 = min(width, (int)(max(x, x + dx) + pad + 1));
    y0 = max(0, (int)(min(y, y + dy) - pad));
    y1 = min(height, (int)(max(y, y + dy) + pad + 1));
    float sum = 0, sideSum = 0;
    // Normalize the swept footprint even when clipped against the page.
    for (int pass = 0; pass < 2; pass++) {
        for (int b = y0; b < y1; b++)
            for (int a = x0; a < x1; a++) {
                float u = a + 0.5f - x, v = b + 0.5f - y;
                float along = u * tx + v * ty;
                float cross = u * ty - v * tx;
                float r = r0 + (radius - r0) * sat(along / length);
                float rough = 0.52f * relief[tex(a, b)] + 0.32f * patch[tex(a, b)];
                if (damp > 0) rough += damp * (0.45f * r * patch[tex(a, b)] + 1.5f * basin[tex(a, b)]);
                float f = sat((r * neck - absf(cross) - rough) * (0.85f - 0.62f * damp) + 0.47f);
                float body = sat(0.5f + along / (1.4f * r0)) - sat(0.5f + (along - length) / (1.4f * radius));
                float weight = f * max(0, body) + (1 - damp) * bead(u - dx, v - dy, radius);
                if (weight <= 0) continue;
                Cell *c = at(a, b, cols);
                if (!c || c->bound < 0) continue;
                if (raised) {
                    // Use only connected low spots. A wide moving footprint
                    // must not paint a crescent on the far side of a ridge.
                    float crest = c->oil;
                    int hops = (int)max(absf(u), absf(v));
                    for (int d = 1; d < hops; d++) {
                        Cell *path = at((int)(x + u * d / hops), (int)(y + v * d / hops), cols);
                        if (path) crest = max(crest, path->bound < 0 ? 32 : path->oil);
                    }
                    weight *= sat((head - 0.79f * crest) * 2) / (1 + 0.55f * c->oil);
                    if (weight <= 0) continue;
                }
                float split = 0.12f + 0.76f * sat(0.5f + cross / r);
                if (!pass) {
                    sum += weight;
                    sideSum += weight * split;
                    continue;
                }
                // Normalize each side, including when a ridge or page
                // boundary clips away most of the receiving footprint.
                float left = weight * split / sideSum;
                float right = weight * (1 - split) / (sum - sideSum);
                float ink = total.mass * right + side.mass * (left - right);
                c->w += total.water * right + side.water * (left - right);
                c->m += ink;
                set(&c->r, rgbm(c) + scale(total.dye, right) + scale(side.dye, left - right));
                int key = (b >> 6) * cols + (a >> 6);
                // A moving tip can land outside the original wet bounds.
                flags[key] = (flags[key] & 0xffff) | 31 | (c->metal > 0 ? 64 : 0);
                // Carry the source's granulating character onto fresh
                // paper. The destination fibres decide which grains stick.
                if (grade > 0.1f && ink > 0.0001f && c->oil < 0.025f) {
                    Block *block = slots[key];
                    unsigned char *site = &block->traps[c - block->cell];
                    unsigned n = tex(a, b);
                    float well = sat(0.21f - 0.76f * relief[n] - 0.16f * mottling[n]);
                    float catchment = min(255, grade * 3.65f * well * sat(ink * 11));
                    if (catchment > *site) {
                        *site = (unsigned char)catchment;
                        flags[key] |= 512;
                    }
                }
            }
        if (!pass && sum <= 0) {
            returnTo->w += total.water;
            returnTo->m += total.mass;
            set(&returnTo->r, rgbm(returnTo) + total.dye);
            return 0;
        }
    }
    summary[0] = feed;
    return radius;
}

// Directional relief shading. The substrate and watercolor film are
// composited optically after transport. No oil pigment enters the wash.
static inline unsigned channel(float x) { return (unsigned)(sat(x) * 255 + 0.5f); }

// Display only. Damp fibres read violet and free surface water turns
// cyan. Leave dry paper completely transparent, even over dark paint.
API(wetness)
void wetness(int damp, int body) {
    for (int i = 0; i < N; i++) {
        float w = paint[i].w;
        float fiber = damp ? stain[i] : 0;
        float surface = sat(w * 1.7f);
        float pool = sat(w * 0.26f);
        unsigned alpha = channel(0.43f * sat(fiber + 6 * w) + 0.19f * surface + 0.16f * pool);
        if (body && (finish[i] & 128) && alpha < 30) {
            pixels[i] = 0x92209aff;
            continue;
        }
        pixels[i] = channel(0.41f - 0.39f * surface + 0.43f * pool) |
                    (channel(0.21f + 0.43f * surface + 0.35f * pool) << 8) | 0x00ff0000 | (alpha << 24);
    }
}

// Walk one pixel at a time on the major axis. The other coordinate
// falls between two rows or columns. Interpolating their heights keeps
// a thin bristle in the shadow even when the light moves by a fraction
// of a degree. Only deep paint needs the longer, more widely spaced taps.
enum { REACH = 16 };
typedef struct {
    int offset;
    float fraction, rise, gain, fade;
} Tap;
typedef struct {
    int pitch, count;
    Tap steps[PAD];
} Ray;
static void rayPath(Ray *ray, float x, float y, float slope, float depth, int far) {
    int vertical = absf(y) > absf(x);
    float major = vertical ? y : x, minor = vertical ? x : y;
    float skew = minor / absf(major);
    float step = __builtin_sqrtf(1 + skew * skew);
    int stride = (major < 0 ? -1 : 1) * (vertical ? PITCH : 1);
    ray->pitch = vertical ? 1 : PITCH;
    ray->count = 0;
    int reach = far ? PAD : REACH;
    for (int i = 1; i < reach; i += i >= 15 ? 3 : 1) {
        float d = i * step;
        if (d >= reach) break;
        float pos = skew * i, lo = __builtin_floorf(pos);
        float fade = (1 - d / reach) * (1 + d * (far ? 0.006f : 0.017f));
        // Concentrate the shadow at the foot of a tall stroke.
        if (far) fade *= 1 / (1 + 0.083f * d);
        ray->steps[ray->count++] = (Tap){i * stride + (int)lo * ray->pitch, pos - lo,
                                       (slope * d + 0.09f) / depth, fade * depth / (0.71f + d * 0.19f),
                                       fade};
    }
}

// Share each tap and its interpolation weights across a span of
// adjacent pixels. The input steps and output masks are four-wide.
enum { SPAN = 4 };
static inline void trace(const float *bed, const Ray *ray, Color *mask) {
    Color base[SPAN];
    for (int j = 0; j < SPAN; j++) {
        base[j] = (Color)wasm_v128_load(bed + 4 * j);
        mask[j] = (Color){0};
    }
    for (int i = 0; i < ray->count; i++) {
        const Tap *tap = ray->steps + i;
        const float *p = bed + tap->offset;
        for (int j = 0; j < SPAN; j++) {
            Color a = (Color)wasm_v128_load(p + 4 * j);
            Color b = (Color)wasm_v128_load(p + 4 * j + ray->pitch);
            Color height = a + (b - a) * tap->fraction;
            Color rise = (height - base[j] - tap->rise) * tap->gain;
            Color cover = (Color)wasm_f32x4_pmin((v128_t)rise, wasm_f32x4_splat(tap->fade));
            mask[j] = (Color)wasm_f32x4_pmax((v128_t)mask[j], (v128_t)cover);
        }
    }
}

typedef struct {
    int x0, y0, x1, y1;
} Rect;
API(shadows)
void shadows(float lx, float ly, float depth, int x0, int y0, int x1, int y1, int far) {
    float horizontal = lx * lx + ly * ly;
    float slope = __builtin_sqrtf(max(0.003f, 1 - horizontal) / horizontal);
    // Sample both halves of the light. Their shadows separate as the
    // distance to the blocking ridge grows.
    Ray a, b;
    rayPath(&a, lx - ly * 0.093f, ly + lx * 0.093f, slope, depth, far);
    rayPath(&b, lx + ly * 0.093f, ly - lx * 0.093f, slope, depth, far);
    for (int y = y0; y < y1; y++)
        for (int x = x0 & -(4 * SPAN); x < x1; x += 4 * SPAN) {
            const float *bed = border + (y + PAD) * PITCH + x + PAD;
            Color left[SPAN], right[SPAN];
            trace(bed, &a, left);
            trace(bed, &b, right);
            for (int j = 0; j < SPAN; j++)
                set(occlusion + y * SIDE + x + 4 * j, (left[j] + right[j]) * 0.5f);
        }
}

// The shader runs across four adjacent paper pixels. All the lanes of a
// Samples value are the same quantity, unlike the RGB lanes of a Color.
typedef Color Samples;
typedef int Indices __attribute__((vector_size(16)));
static inline Samples four(float x) { return (Samples)wasm_f32x4_splat(x); }
static inline Samples read4(const float *a) { return (Samples)wasm_v128_load(a); }
static inline Samples lower(Samples a, Samples b) { return (Samples)wasm_f32x4_pmin((v128_t)a, (v128_t)b); }
static inline Samples upper(Samples a, Samples b) { return (Samples)wasm_f32x4_pmax((v128_t)a, (v128_t)b); }
static inline Samples sat4(Samples v) { return upper(four(0), lower(four(1), v)); }
static inline Samples mask4(Samples v, v128_t mask) { return (Samples)wasm_v128_and((v128_t)v, mask); }
static inline v128_t above(Samples v, float n) { return wasm_f32x4_gt((v128_t)v, wasm_f32x4_splat(n)); }
static inline Samples wetRow(const Cell *c) { return (Samples){c[0].w, c[1].w, c[2].w, c[3].w}; }
static inline Samples texture4(const float *field, int x, int y) {
    int n = tex(x, y);
    if ((n & 511) <= 508) return read4(field + n);
    return (Samples){field[n], field[tex(x + 1, y)], field[tex(x + 2, y)], field[tex(x + 3, y)]};
}

static inline Samples transmit4(Samples k, float a, float b, float c, float d) {
    Samples density = lower(four(8191), upper(four(0), (Samples){a, b, c, d} * k * 1024.f));
    Indices i = (Indices)wasm_i32x4_trunc_sat_f32x4((v128_t)density);
    return (Samples){reflectance[i[0]], reflectance[i[1]], reflectance[i[2]], reflectance[i[3]]};
}
static inline v128_t bytes4(Samples v) {
    return wasm_i32x4_trunc_sat_f32x4((v128_t)(v * 255.f + 0.5f));
}
static inline void pack4(unsigned *dst, Samples r, Samples g, Samples b, Samples a) {
    v128_t rg = wasm_i16x8_narrow_i32x4(bytes4(r), bytes4(g));
    v128_t ba = wasm_i16x8_narrow_i32x4(bytes4(b), bytes4(a));
    v128_t v = wasm_u8x16_narrow_i16x8(rg, ba);
    wasm_v128_store(dst, wasm_i8x16_shuffle(v, v, 0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15));
}

static inline Color incident(int index, float u, float v) {
    const Color *p = environment + index;
    Color top = p[0] + scale(p[1] - p[0], u);
    Color bottom = p[128] + scale(p[129] - p[128], u);
    return top + scale(bottom - top, v);
}

// Project the four reflected viewing rays into the light rig. Each local
// facet sees a different part of the scene, even across a tile boundary.
static inline void reflection4(Samples vx, float vy, Samples nx, Samples ny, float lx, float ly,
                               int n, Samples edge, Samples alpha, Samples amount, Samples rough,
                               Samples *r, Samples *g, Samples *b) {
    Samples dot = 2 * (1 + vx * nx + vy * ny) / (1 + nx * nx + ny * ny);
    Samples inv = 0.68f / (Samples)wasm_f32x4_sqrt((v128_t)(1 + vx * vx + vy * vy));
    Samples u = 63.5f * (1 + (dot * nx - vx) * inv + 0.61f * lx);
    Samples v = 63.5f * (1 + (dot * ny - vy) * inv + 0.61f * ly);
    u = lower(four(126.999f), upper(four(0), u));
    v = lower(four(126.999f), upper(four(0), v));
    Indices x = (Indices)wasm_i32x4_trunc_sat_f32x4((v128_t)u);
    Indices y = (Indices)wasm_i32x4_trunc_sat_f32x4((v128_t)v);
    u -= (Samples)wasm_f32x4_convert_i32x4((v128_t)x);
    v -= (Samples)wasm_f32x4_convert_i32x4((v128_t)y);
    Indices i = y * 128 + x;
    Color p0 = incident(i[0], u[0], v[0]), p1 = incident(i[1], u[1], v[1]);
    Color p2 = incident(i[2], u[2], v[2]), p3 = incident(i[3], u[3], v[3]);
    if (wasm_v128_any_true(above(rough, 0))) {
        p0 += scale(diffuse[i[0]] - p0, rough[0]);
        p1 += scale(diffuse[i[1]] - p1, rough[1]);
        p2 += scale(diffuse[i[2]] - p2, rough[2]);
        p3 += scale(diffuse[i[3]] - p3, rough[3]);
    }
    // Reflect only the pigment. A transparent wash must leave the paper
    // underneath it alone.
    Samples scatter = 0.96f + 0.038f * read4(mottling + n) + 0.05f * read4(basin + n);
    Samples glint = alpha * (0.023f + 0.34f * edge * edge);
    Samples support = 1 - alpha;
    Samples red = (Samples){p0[0], p1[0], p2[0], p3[0]} * ((*r - support) * scatter + glint);
    Samples green = (Samples){p0[1], p1[1], p2[1], p3[1]} * ((*g - support) * scatter + glint);
    Samples blue = (Samples){p0[2], p1[2], p2[2], p3[2]} * ((*b - support) * scatter + glint);
    // A shared soft shoulder keeps a gold highlight from turning yellow
    // and a ruby one from turning purple. A neutral metal can approach white.
    Samples peak = upper(red, upper(green, blue));
    Samples over = upper(four(0), peak - 0.81f * alpha);
    Samples excess = over * over / (peak * (over + 0.19f * alpha) + 0.0001f);
    Samples neutral = lower(*r, lower(*g, *b)) - support;
    Samples bleach = sat4((0.48f + 0.92f * neutral) * excess);
    Samples gain = (1 - excess) * (1 - bleach);
    Samples base = support + alpha * bleach;
    *r += (red * gain + base - *r) * amount;
    *g += (green * gain + base - *g) * amount;
    *b += (blue * gain + base - *b) * amount;
}

static __attribute__((always_inline)) inline void render(int plain, int x0, int y0, float depth, float lx,
                                                         float ly, float gloss, float shadow, int oil,
                                                         int damp, float heightScale, int width,
                                                         int height, Rect rect, int cast) {
    int buried = oil & 4;
    oil &= 3;
    float lz = __builtin_sqrtf(max(0.003f, 1 - lx * lx - ly * ly));
    float invSize = 1 / max(width, height);
    for (int y = rect.y0; y < rect.y1; y++)
        for (int x = rect.x0; x < rect.x1; x += 4) {
            int i = y * 64 + x;
            const Cell *c = &paint[i];
            Samples w = wetRow(c), m = {c[0].m, c[1].m, c[2].m, c[3].m};
            Samples fiber = damp ? read4(stain + i) : four(0);
            Samples shade = cast ? 0.69f * shadow * read4(occlusion + i) : four(0);
            Samples h = plain ? four(0) : (Samples){c[0].oil, c[1].oil, c[2].oil, c[3].oil};
            v128_t active = wasm_v128_or(above(m, 0.00001f), above(w + fiber + h, 0));
            if (!wasm_v128_any_true(active)) {
                wasm_v128_store(pixels + i, wasm_i32x4_shl(bytes4(shade), 24));
                continue;
            }
            int tx = x + x0, ty = y + y0, n = tex(tx, ty);
            Samples grain = read4(relief + n) * depth;
            Samples wet = sat4(w * 1.3f), coat = sat4(h * 2.6f);
            // A flooded suspension scatters more light than a deposited
            // stain. Keep a concentrated moving edge as the bed clears.
            Samples mass = upper(m, four(1));
            Samples k = (1 + 0.42f * (1 - 1 / mass)) / mass;
            Samples fixed = {c[0].bound, c[1].bound, c[2].bound, c[3].bound};
            Samples suspended = sat4((m - fixed) / upper(m, four(1e-12f)));
            k *= (1 + wet * 0.036f - 0.29f * suspended * sat4(w * 0.42f)) * (1 - 0.067f * grain);
            // A thin deposit on sealed oil sits above the surface and
            // filters both incident and returning light.
            if (oil) k *= 1 + coat * ((0.96f - 0.31f * wet) * sat4(1 - m) + 0.08f * sat4(m));
            Samples r = transmit4(k, c[0].r, c[1].r, c[2].r, c[3].r);
            Samples g = transmit4(k, c[0].g, c[1].g, c[2].g, c[3].g);
            Samples b = transmit4(k, c[0].b, c[1].b, c[2].b, c[3].b);
            Samples alpha = sat4(1 - lower(r, lower(g, b)) + lower(four(1), m) * 0.055f);
            Samples dark = (wet * 0.058f + fiber * 0.035f) * (1 + 0.27f * grain) * (1 - coat);
            Samples metal = plain ? four(0)
                                  : (Samples){c[0].metal, c[1].metal, c[2].metal, c[3].metal} / (m + 0.0001f);
            alpha += (1 - alpha) * metal * sat4(m * 1.8f);
            alpha += (1 - alpha) * dark;
            r *= 1 - 0.91f * dark;
            g *= 1 - 0.55f * dark;
            b *= 1 - 0.18f * dark;
            v128_t painted = above(coat, 0);
            Samples glaze = four(0);
            if (oil && wasm_v128_any_true(painted)) {
                const float *base = oils + 4 * i;
                Samples oilR = transmit4(four(1), base[0], base[4], base[8], base[12]);
                Samples oilG = transmit4(four(1), base[1], base[5], base[9], base[13]);
                Samples oilB = transmit4(four(1), base[2], base[6], base[10], base[14]);
                // A stain under a feathered edge shows only through the
                // uncovered area. It cannot color the new oil's glints.
                Samples body = coat;
                if (buried && wasm_v128_any_true(above(1 - coat, 0))) {
                    const float *p = paperStain + 5 * i;
                    Samples pm = {p[0], p[5], p[10], p[15]};
                    Samples thick = upper(pm, four(1));
                    Samples pk = (1 + 0.42f * (1 - 1 / thick)) / thick * (1 - 0.067f * grain);
                    Samples pr = transmit4(pk, p[1], p[6], p[11], p[16]);
                    Samples pg = transmit4(pk, p[2], p[7], p[12], p[17]);
                    Samples pb = transmit4(pk, p[3], p[8], p[13], p[18]);
                    Samples pa = sat4(1 - lower(pr, lower(pg, pb)) + lower(four(1), pm) * 0.055f);
                    body += (1 - coat) * pa;
                    oilR = pr + (oilR - pr) * coat;
                    oilG = pg + (oilG - pg) * coat;
                    oilB = pb + (oilB - pb) * coat;
                } else {
                    oilR = 1 - coat * (1 - oilR);
                    oilG = 1 - coat * (1 - oilG);
                    oilB = 1 - coat * (1 - oilB);
                }
                // Scattering by the top pigment competes with the light
                // transmitted from the buried paint. Clear water adds no dye.
                glaze = alpha * coat;
                // In a loose film most of the return is filtered oil.
                // Dried particles scatter their own color above the oil.
                // The reflectance over white already includes (1 - alpha)
                // from the support. Remove that contribution before adding
                // the actual support, avoiding a pale fringe on dark coats.
                Samples scatter = (0.82f - 0.42f * suspended * wet) * sat4(m * 1.7f);
                Samples open = (1 - alpha) * scatter;
                r -= (1 - oilR) * (r * (1 - scatter) + open);
                g -= (1 - oilG) * (g * (1 - scatter) + open);
                b -= (1 - oilB) * (b * (1 - scatter) + open);
                Samples flakes = {base[3], base[7], base[11], base[15]};
                Samples mixed = metal * alpha + (1 - alpha * 0.91f) * coat * (1 - alpha * scatter) * flakes;
                metal = (Samples)wasm_v128_bitselect((v128_t)mixed, (v128_t)metal, painted);
                alpha += (1 - alpha) * body;
            }
            Samples light = four(1), spec = four(0), sparkle = four(0);
            v128_t raised = wasm_v128_or(painted, above(metal, 0));
            v128_t pooled = above(w, 0.16f);
            if (wasm_v128_any_true(wasm_v128_or(raised, pooled))) {
                const float *bed = border + (y + PAD) * PITCH + x + PAD;
                Samples nx = four(0), ny = four(0);
                if (heightScale > 0 && wasm_v128_any_true(painted)) {
                    nx = mask4((read4(bed - 1) - read4(bed + 1)) * 0.48f * heightScale, painted);
                    ny = mask4((read4(bed - PITCH) - read4(bed + PITCH)) * 0.48f * heightScale, painted);
                }
                // The lamp and viewer subtend different angles across
                // a long stroke. Both surfaces see the same light.
                Samples vx = (0.5f * width - (Samples){tx, tx + 1, tx + 2, tx + 3}) * invSize * 1.76f;
                float vy = (0.5f * height - ty) * invSize * 1.76f;
                Samples hx = lx + vx * 0.62f;
                float hy = ly + vy * 0.62f, hz = lz + 1;
                Samples halfLen = 1 / (Samples)wasm_f32x4_sqrt((v128_t)(hx * hx + hy * hy + hz * hz));
                Samples film = sat4((w - 0.16f) * 1.35f);
                if (wasm_v128_any_true(pooled)) {
                    // The wet highlight follows the free surface. A pool
                    // filling a groove can be level over a sloping bed.
                    Samples left = {x ? c[-1].w : waterBorder[y], w[0], w[1], w[2]};
                    Samples right = {w[1], w[2], w[3], x < 60 ? c[4].w : waterBorder[64 + y]};
                    Samples up = y ? wetRow(c - 64) : read4(waterBorder + 128 + x);
                    Samples down = y < 63 ? wetRow(c + 64) : read4(waterBorder + 192 + x);
                    Samples slope = (1 + 1.9f * coat) / (1 + 0.21f * w);
                    Samples filmScale = 0.48f * (1 + coat * (heightScale - 1));
                    Samples wx = (nx + (left - right) * filmScale) * slope;
                    Samples wy = (ny + (up - down) * filmScale) * slope;
                    Samples inv = 1 / (Samples)wasm_f32x4_sqrt((v128_t)(1 + wx * wx + wy * wy));
                    Samples half = sat4((hx * wx + hy * wy + hz) * inv * halfLen);
                    Samples h2 = half * half, h4 = h2 * h2, h8 = h4 * h4, h16 = h8 * h8;
                    Samples facing = (lx * wx + ly * wy) * inv, rim = 1 - inv;
                    Samples back = upper(four(0), -facing);
                    // A bead bends incident light away from the near
                    // lip and concentrates it on the far side.
                    sparkle = gloss * film * (1 - shade) *
                        (0.055f * h8 + (0.18f + 0.70f * rim + 0.16f * coat) * h16 * h8 +
                         0.05f * rim + 0.10f * back * back);
                    shade += (1 - shade) * film * shadow * (0.11f * coat +
                        upper(four(0), 0.40f * rim + 0.34f * facing));
                }
                if (wasm_v128_any_true(raised)) {
                    Samples grainScale = mask4(0.019f + 0.031f * metal, raised);
                    nx += grainScale * (texture4(relief, tx - 1, ty) - texture4(relief, tx + 1, ty));
                    ny += grainScale * (read4(relief + tex(tx, ty - 1)) - read4(relief + tex(tx, ty + 1)));
                    Samples inv = 1 / (Samples)wasm_f32x4_sqrt((v128_t)(1 + nx * nx + ny * ny));
                    Samples incidence = lx * nx + ly * ny + lz;
                    Samples half = sat4((hx * nx + hy * ny + hz) * inv * halfLen);
                    Samples h2 = half * half, h4 = h2 * h2, h12 = h4 * h4 * h4, h24 = h12 * h12;
                    light += shadow * coat * (1 - film * 0.36f) * (incidence * inv - lz) * 0.68f;
                    spec = gloss * coat * 0.81f * h24 * h12 * (1 - 0.89f * metal);
                    if (oil == 2) {
                        // Soft oils have a narrow glint. A stiff, chalky paste
                        // scatters it across a much broader area. Preserve the
                        // independent metal reflection and clear film above.
                        Samples stiff = (Samples){finish[i] & 127, finish[i+1] & 127,
                                                  finish[i+2] & 127, finish[i+3] & 127} * 0.01f;
                        Samples matte = sat4((stiff - 0.49f) * 1.92f) * (1 - metal);
                        // Light reflected off the canvas softens the
                        // black line along a back-facing bevel.
                        Samples edgeFill = coat * (1 - inv) * (1 - film);
                        shade *= 1 - 0.52f * edgeFill;
                        light += edgeFill * shadow * sat4(1 - light) * 0.75f;
                        spec = spec * (1 - 0.90f * matte) + gloss * coat * matte * 0.19f * h12;
                        if (heightScale > 0) {
                            // The rounded lip of a stroke reflects a strip of the lamp.
                            // Use the slope across the lip, so individual grains don't
                            // split the highlight into a row of bright specks.
                            Samples west = read4(bed - 3), east = read4(bed + 3);
                            Samples north = read4(bed - 3 * PITCH), south = read4(bed + 3 * PITCH);
                            Samples bowl = west + east + north + south - 4 * h;
                            Samples peak = sat4((-bowl - 1.25f) * heightScale * 0.19f);
                            if (gloss > 0 && wasm_v128_any_true(above(peak, 0))) {
                                Samples sx = (west - east) * heightScale * 0.15f;
                                Samples sy = (north - south) * heightScale * 0.15f;
                                Samples slope = (Samples)wasm_f32x4_sqrt((v128_t)(1 + sx * sx + sy * sy));
                                Samples shine = sat4((hx * sx + hy * sy + hz) * halfLen / slope);
                                shine *= shine;
                                shine *= shine;
                                Samples glint = sat4(gloss * coat * (1 - metal) * (1 - 0.86f * matte) * peak *
                                    shine * shine * (0.52f + 0.78f * shine));
                                spec += (1 - spec) * glint * (2 - glint);
                            }
                            // Dull only the recessed hinges of overlapping paint.
                            Samples cavity = sat4((bowl - 0.42f) * heightScale * 0.12f);
                            shade += (1 - shade) * cavity * coat * shadow * (0.21f - 0.15f * film);
                            // Light bounces between adjacent pale ridges. Keep the
                            // cast shadow on bare paper and on dark pigments.
                            Samples chalk = sat4((lower(r, lower(g, b)) - 0.55f) * 2.7f) * coat * (1 - metal);
                            Samples bounce = chalk * sat4(h * 0.65f) * (0.23f + 0.14f * cavity);
                            shade *= 1 - bounce;
                            light += bounce * sat4(1 - light);
                        }
                    }
                    if (gloss > 0 && wasm_v128_any_true(above(metal, 0))) {
                        // A wider normal preserves recognizable window shapes
                        // on a surface made of many small metallic facets.
                        Samples mx = nx * 0.25f, my = ny * 0.25f;
                        if (heightScale > 0 && wasm_v128_any_true(painted)) {
                            mx += mask4((read4(bed - 3) - read4(bed + 3)) * heightScale * 0.04f, painted);
                            my += mask4((read4(bed - 3 * PITCH) - read4(bed + 3 * PITCH)) * heightScale * 0.04f, painted);
                        }
                        mx += 0.019f * read4(patch + n) + 0.013f * read4(basin + n);
                        my += 0.016f * texture4(patch, tx + 217, ty + 137) - 0.009f * read4(basin + n);
                        // A continuous leaf reflects the room. Mica on paper
                        // settles into many facets with distinct normals. Use
                        // anchored grain so relighting never re-rolls flakes.
                        Samples oilRough = four(0);
                        if (oil == 2)
                            oilRough = (Samples){finish[i] >> 8, finish[i+1] >> 8,
                                                 finish[i+2] >> 8, finish[i+3] >> 8} * 0.01f;
                        Samples rough = (1 - coat) * 0.77f + coat * oilRough * 0.12f;
                        Samples facet = read4(mottling + n);
                        mx += rough * (facet * 0.23f + grain * 0.11f + 0.13f * read4(patch + n));
                        my += rough * texture4(mottling, tx + 71, ty + 13) * 0.23f;
                        Samples fleck = sat4(0.45f + facet * 0.88f - grain * 0.44f - 0.26f * read4(basin + n));
                        Samples reflectivity = 1 - rough * (0.89f - 0.42f * fleck * fleck) - coat * oilRough * 0.48f;
                        Samples edge = 1 - inv, amount = sat4(metal) * gloss * reflectivity;
                        reflection4(vx, vy, mx, my, lx, ly, n, edge, alpha, amount, oilRough * coat, &r, &g, &b);
                        spec += amount * (0.16f * h24 + 0.31f * edge);
                    }
                    // Tint the underlying specular response. The clear
                    // liquid's own sparkle is composited separately above.
                    if (oil) {
                        spec *= 1 - 0.95f * glaze;
                        light -= upper(four(0), light - 1) * glaze * 0.82f;
                    }
                    spec *= 1 - film * 0.78f;
                    light *= 1 - spec;
                }
            }
            // Composite the reflected light above the pigment and its
            // shadow. A clear drop can glint even when it contains no dye.
            Samples alphaOut = (Samples)wasm_v128_bitselect(
                (v128_t)(alpha + (1 - alpha) * shade), (v128_t)shade, active);
            alphaOut += (1 - alphaOut) * sparkle;
            Samples norm = 1 / upper(alphaOut, four(0.00001f));
            Samples weight = (1 - sparkle) * (1 - shade) * norm;
            Samples factor = light * weight;
            Samples bias = (spec * alpha - light * (1 - alpha)) * weight + sparkle * norm;
            pack4(pixels + i, mask4(r * factor + bias, active), mask4(g * factor + bias, active),
                  mask4(b * factor + bias, active), alphaOut);
        }
}

// Specialize the common wash-only tile at compile time. It has no
// neighboring relief to trace and no metal facets to reflect the light.
API(shade)
void shade(int x0, int y0, float depth, float lx, float ly, float gloss, float shadow, int oil, int damp,
           float heightScale, int width, int height, int raised, int left, int top, int right, int bottom,
           int cast) {
    Rect rect = {left, top, right, bottom};
    if (!raised && !oil && !heightScale)
        render(1, x0, y0, depth, lx, ly, gloss, shadow, 0, damp, 0, width, height, rect, 0);
    else
        render(0, x0, y0, depth, lx, ly, gloss, shadow, oil, damp, heightScale, width, height, rect, cast);
}

#pragma clang fp reassociate(off) reciprocal(off)
#include "brush.h"
#include "pickup.h"
#include "drag.h"
