// Capillary transport and drying, four cells at a time. The sweeps
// alternate between x and y, and the lanes always lie across the sweep:
// four columns when water moves down the tile, four rows when it moves to
// the right. No lane then depends on another, even in the bloom, which
// edits a cell and an earlier one on the same line in place. Keep the
// formulas in sync with flow.wgsl. Water, pigment and height are never
// negative, so many of its clamps need only one side here.
typedef struct {
    Samples w, m, r, g, b, metal, bound, oil;
} Cells;

static __attribute__((always_inline)) inline void turn(v128_t *a, v128_t *b, v128_t *c, v128_t *d) {
    v128_t ab = wasm_i32x4_shuffle(*a, *b, 0, 4, 1, 5), AB = wasm_i32x4_shuffle(*a, *b, 2, 6, 3, 7);
    v128_t cd = wasm_i32x4_shuffle(*c, *d, 0, 4, 1, 5), CD = wasm_i32x4_shuffle(*c, *d, 2, 6, 3, 7);
    *a = wasm_i64x2_shuffle(ab, cd, 0, 2);
    *b = wasm_i64x2_shuffle(ab, cd, 1, 3);
    *c = wasm_i64x2_shuffle(AB, CD, 0, 2);
    *d = wasm_i64x2_shuffle(AB, CD, 1, 3);
}
static __attribute__((always_inline)) inline Cells load4(const Cell *a, const Cell *b, const Cell *c, const Cell *d) {
    v128_t w = wasm_v128_load(&a->w), m = wasm_v128_load(&b->w);
    v128_t r = wasm_v128_load(&c->w), g = wasm_v128_load(&d->w);
    v128_t blue = wasm_v128_load(&a->b), metal = wasm_v128_load(&b->b);
    v128_t bound = wasm_v128_load(&c->b), oil = wasm_v128_load(&d->b);
    turn(&w, &m, &r, &g);
    turn(&blue, &metal, &bound, &oil);
    return (Cells){(Samples)w, (Samples)m, (Samples)r, (Samples)g,
                   (Samples)blue, (Samples)metal, (Samples)bound, (Samples)oil};
}
static __attribute__((always_inline)) inline void store4(const Cells *v, Cell *a, Cell *b, Cell *c, Cell *d) {
    v128_t w = (v128_t)v->w, m = (v128_t)v->m, r = (v128_t)v->r, g = (v128_t)v->g;
    v128_t blue = (v128_t)v->b, metal = (v128_t)v->metal, bound = (v128_t)v->bound, oil = (v128_t)v->oil;
    turn(&w, &m, &r, &g);
    turn(&blue, &metal, &bound, &oil);
    wasm_v128_store(&a->w, w);
    wasm_v128_store(&b->w, m);
    wasm_v128_store(&c->w, r);
    wasm_v128_store(&d->w, g);
    wasm_v128_store(&a->b, blue);
    wasm_v128_store(&b->b, metal);
    wasm_v128_store(&c->b, bound);
    wasm_v128_store(&d->b, oil);
}
static __attribute__((always_inline)) inline Samples lanes(const float *p, int stride) {
    return stride == 1 ? read4(p) : (Samples){p[0], p[stride], p[2 * stride], p[3 * stride]};
}

static inline Samples pick(Indices on, Samples a, Samples b) { return (Samples)((on & (Indices)a) | (~on & (Indices)b)); }
static inline Samples only(Indices on, Samples a) { return (Samples)(on & (Indices)a); }
static inline Samples abs4(Samples a) { return (Samples)wasm_f32x4_abs((v128_t)a); }
static inline int any(Indices on) { return wasm_v128_any_true((v128_t)on); }
static inline unsigned bits(Indices on) { return wasm_i32x4_bitmask((v128_t)on); }
static inline float sum4(Samples a) { return a[0] + a[1] + a[2] + a[3]; }

// Signed water and pigment flux per shared face. Water moves down a
// hydraulic gradient. As a film thins, pinning arrests the contact line
// and faster evaporation at that line draws suspended color into the rim.
// h and j are the paper sites of a and b, with the lanes a pitch apart.
static __attribute__((always_inline)) inline Flux face(const Cells *a, const Cells *b, int raised,
                                                       Samples drive, float spread, unsigned h, unsigned j,
                                                       int pitch, float tooth, float mobility, float edge) {
    Samples wa = a->w, wb = b->w;
    // A negative bound is a dry cell sealed under masking fluid.
    Indices live = (wa + wb >= 0.00001f) & (a->bound >= 0) & (b->bound >= 0);
    if (!any(live)) return (Flux){0};
    Indices oily = raised ? a->oil + b->oil > 0.025f : (Indices){0};
    Samples low = lower(wa, wb), high = upper(wa, wb);
    Samples terrain = (lanes(relief + h, pitch) - lanes(relief + j, pitch)) * tooth;
    Samples pressure = (wa - wb) + terrain * lower(four(0.16f), low * 0.8f);
    Samples grav = drive * sat4((high - 0.16f) * 0.85f);
    // Bulk drainage already carries deep water. Limit the local push on
    // paper so an uphill pressure gradient can spread a backed-up lip.
    Samples sourceFilm = pick(grav > 0, wa, wb);
    Samples push = grav * pick(oily, sourceFilm, lower(four(1.7f), sourceFilm));
    Samples flux = pressure * spread + push;
    Samples mobilityA = four(1), mobilityB = four(1);
    if (raised && any(oily)) {
        // A thin film retracts into drops on oily peaks. A deep pool
        // overtops the same ridges. The lip repels but never blocks water.
        Samples step = a->oil - b->oil;
        Samples slope = 0.20f * (lanes(basin + h, pitch) - lanes(basin + j, pitch)) + 0.018f * terrain;
        Samples driveOil = slope + 0.42f * step;
        Samples onOil = lower(four(1), lower(a->oil, b->oil) * 7);
        // A deep, connected pool levels its free surface, even over
        // combed oil. Only expose the fine texture and dewetting forces
        // as the film thins. Otherwise a level pool breaks into glitter.
        Samples submerged = onOil * sat4((wa + wb - 0.74f) * 0.82f);
        Samples beading = pressure * spread * (1 - onOil * (0.60f + 0.52f * upper(four(0), 1 - high * 0.58f))) +
                          lower(four(1), 0.55f * high) * upper(four(-0.18f), lower(four(0.18f), driveOil));
        Samples film = push + (1 - submerged) * beading + submerged * (wa - wb + step) * 0.138f;
        // Compare free surface heights. A shallow wash cannot climb an
        // exposed ledge, but the water backing up behind it eventually can.
        Samples climb = sat4((pick(film > 0, wa, wb) - abs4(step) * 0.85f) * 2.2f);
        film *= pick((film * step < 0) & (abs4(step) > 0.35f), climb, four(1));
        Indices thin = (low < 0.03f) & (high < 1.35f) & (abs4(grav) < 0.1f);
        film *= pick(thin, lower(four(1), low * 33.4f + high * 0.075f), four(1));
        flux = pick(oily, film, flux);
        mobilityA = pick(oily & (a->oil > 0.025f), four(1.34f), mobilityA);
        mobilityB = pick(oily & (b->oil > 0.025f), four(1.34f), mobilityB);
    }
    Samples from = pick(flux > 0, wa, wb);
    Samples limit = from * (0.114f + only(flux * drive > 0, abs4(drive) * 0.31f));
    flux = only(live, upper(-limit, lower(limit, flux)));
    Indices pinned = live & (low < 0.065f) & ~oily;
    if (any(pinned)) {
        Indices dry = wa > wb;
        // Fronts finger along connected low fibres. A coarse patch sets
        // the lobe, finer grain breaks its rim. A flooded film smooths out.
        Samples coarse = pick(dry, lanes(patch + j, pitch), lanes(patch + h, pitch));
        Samples hollow = pick(dry, lanes(basin + j, pitch), lanes(basin + h, pitch));
        Samples grain = pick(dry, lanes(relief + j, pitch), lanes(relief + h, pitch));
        Samples resist = tooth * (0.32f * grain + 0.86f * coarse + 0.42f * hollow);
        Samples invade = sat4((high - 0.35f - resist) * 1.6f) * sat4(0.62f - 1.18f * resist);
        flux *= pick(pinned, upper(low * 15.38f, invade), four(1));
    }
    live &= a->m + b->m >= 1e-8f;
    if (!any(live)) return (Flux){flux};

    // Counterflow in a connected wet film diffuses pigment even on a
    // level canvas. Only unbound color travels, including metallic flakes.
    // At the pinned boundary, replenishment in the surface film carries
    // particles faster than the depth-averaged water flux. As the wet
    // front recedes they stop diffusing back into the interior.
    Samples rim = only(~oily, upper(four(0), 1 - low * 1.55f) * lower(four(1), low * 27));
    Samples D = mobility * (0.038f + only(~oily, 0.043f * sat4(low - 0.18f))) * lower(four(1), low * 4) *
                (1 - min(0.91f, 0.52f * edge) * rim);
    if (raised && any(oily)) {
        // Two wet cells on either side of a tall knife edge may have no
        // common water column. Pigment can spill down the step with the
        // falling film, but diffuses up it only once the films connect.
        Samples overlap = lower(a->oil + wa, b->oil + wb) - upper(a->oil, b->oil);
        D *= pick(oily, (0.15f + 0.85f * lower(four(1), low * 0.97f)) * sat4(overlap * 4), four(1));
    }
    Samples adv = abs4(flux) / (from + 0.0001f);
    adv += only(flux * pressure > 0, edge * rim * 0.80f * upper(four(0), abs4(pressure) - 0.012f));
    Samples outA = lower(0.115f + upper(four(0), drive) * 0.31f, (D + only(flux > 0, adv)) * mobilityA);
    Samples outB = lower(0.115f + upper(four(0), -drive) * 0.31f, (D + only(flux < 0, adv)) * mobilityB);
    Samples left = only(live, outA * upper(four(0), a->m - a->bound));
    Samples right = only(live, outB * upper(four(0), b->m - b->bound));
    Samples p = left / upper(a->m, four(1e-12f)), q = right / upper(b->m, four(1e-12f));
    return (Flux){flux, left - right, a->r * p - b->r * q, a->g * p - b->g * q,
                  a->b * p - b->b * q, a->metal * p - b->metal * q};
}

// Dispersion inside a connected wet film is much faster than wicking
// across its contact line. Exchange unbound pigment with an earlier
// sample along the current sweep. The path length resets on dry paper
// and on oil. Alternating distances prevent a lattice of repeated marks.
static __attribute__((always_inline)) inline void bloom(Cells *a, Cells *b, Indices live, Samples dampA,
                                                        Samples dampB, Samples strength, float edge,
                                                        int moving, Samples channel) {
    Samples low = lower(a->w, b->w);
    Samples left, right;
    if (moving) {
        // Downhill transport moves the water. Exchange just the suspended
        // fraction here, fading to zero before either end of the path dries.
        left = right = strength * sat4((low - 0.1f) * 2.3f);
    } else {
        // Completely flooded paper. Equalize the film and diffuse the
        // color, with a slight outward bias along the pressure gradient.
        Samples difference = a->w - b->w;
        Samples water = strength * 0.28f * difference;
        Samples drift = strength * upper(four(-0.32f), lower(four(0.32f), difference * 0.087f));
        left = strength + drift;
        right = strength - drift;
        Indices deep = low > 1.08f;
        if (any(live & ~deep)) {
            // A film can still feed a backrun through damp fibers after the
            // surface sheen has disappeared. Dry gaps break the path in solve().
            Samples high = upper(a->w, b->w);
            live &= high >= 0.045f;
            Samples damp = sat4((pick(difference > 0, dampB, dampA) - 0.18f) * 1.8f);
            Samples path = upper(lower(four(1), low * 1.3f), damp * 0.72f);
            Samples pulse = sat4((abs4(difference) - 0.045f) * 1.35f) * sat4(1.15f - low);
            // When fresh water meets a partially dried stain, local suction
            // drives lobes out into damp paper. Limit the pressure impulse so
            // neither the liquid nor its pigment can overdraw the source.
            Samples suction = damp * lower(four(1), abs4(difference) * 4) * upper(four(0), 1 - 2 * low);
            Samples flow = 0.28f + 0.22f * pulse + suction * (0.38f + 1.28f * channel);
            Samples film = strength * path * lower(four(1.16f), upper(four(0.045f), flow)) * difference;
            water = pick(deep, water, film);
            // Only arrival of fresh liquid can lift a stain. Carry the mobile
            // fraction outward, then let diffusion resume as pressure falls.
            Samples lift = only(live & ~deep, upper(four(0), 1.98f - 9 * low) * damp * film * (1 + 0.32f * suction));
            Samples kept = 1 - lower(four(1), abs4(lift));
            a->bound *= pick(difference > 0, four(1), kept);
            b->bound *= pick(difference > 0, kept, four(1));
            Samples carry = film * (1 + (0.8f + 0.9f * edge) * pulse) / (high + 0.035f);
            Samples mix = strength * sat4((low - 0.1f) * 1.04f) * (1 - 0.86f * pulse);
            left = pick(deep, left, lower(four(0.94f), mix + upper(four(0), carry)));
            right = pick(deep, right, lower(four(0.94f), mix - lower(four(0), carry)));
        }
        water = only(live, water);
        a->w -= water;
        b->w += water;
    }
    left = only(live, left) * upper(four(0), a->m - a->bound);
    right = only(live, right) * upper(four(0), b->m - b->bound);
    Samples p = left / upper(a->m, four(1e-12f)), q = right / upper(b->m, four(1e-12f));
    Samples r = a->r * p - b->r * q, g = a->g * p - b->g * q;
    Samples blue = a->b * p - b->b * q, metal = a->metal * p - b->metal * q;
    a->m += right - left;
    b->m += left - right;
    a->r -= r;
    b->r += r;
    a->g -= g;
    b->g += g;
    a->b -= blue;
    b->b += blue;
    a->metal -= metal;
    b->metal += metal;
}

// A contact line pins to a step, but a convex crown between two
// oil-filled grooves sheds dilute color in both directions. Concentrated
// paint leaves more behind, even at the same film depth. This returns
// a floor on bound mass, never new pigment. The dryer uses it too.
static inline Samples pin4(Samples left, Samples height, Samples right, Samples mass, Samples film,
                           Samples coarse, Samples hollow) {
    Samples a = height - left, b = height - right;
    Samples lip = sat4((upper(abs4(a), abs4(b)) - 0.14f) * 1.6f);
    Samples crown = sat4((a + b - 0.1f) * 1.25f);
    Samples solids = sat4(mass / (film + 0.32f));
    lip *= 1 - only(lower(left, right) > 0.025f, crown * (0.96f - 0.65f * solids * solids));
    Samples grip = (0.012f + 0.52f * lip) * (1 + 0.32f * coarse - 0.14f * hollow);
    grip /= 1 + upper(four(0), film - 1.35f) * 0.58f;
    return lower(mass, four(1.35f)) * sat4(grip);
}
API(pinOil) float pinOil(float left, float height, float right, float mass, float film, unsigned h) {
    return pin4(four(left), four(height), four(right), four(mass), four(film), four(patch[h]), four(basin[h]))[0];
}

// Wind belongs to the outgoing face. Find the speed of the whole tile
// along this sweep before the air slows down.
static int blow(int axis, float gx, float gy) {
    float strongest = 0;
    for (int i = 0; i < N; i++) {
        float vx = gx + wind[2 * i], vy = gy + wind[2 * i + 1];
        gust[i] = (axis ? vy : vx) / max(1, (absf(vx) + absf(vy)) / 0.42f);
        wind[2 * i] *= 0.91f;
        wind[2 * i + 1] *= 0.91f;
        strongest = max(strongest, absf(wind[2 * i]) + absf(wind[2 * i + 1]));
    }
    return strongest > 0.005f;
}

// One rolling flux per line of the sweep. No full-size scratch textures,
// neighbor lookups in JS, or order-dependent in-place advection.
static __attribute__((always_inline)) inline int
solve(int axis, int raised, Block *block, Block *after, int x0, int y0, int width, int height, float gx,
      float gy, float absorb, float spread, float tooth, int blowing, int granulating, int phase, int cols,
      float diffusion, float mobility, float edge, float drying) {
    diffusion *= mobility;
    // Once gravity dominates, sample fewer, longer connected paths.
    // The paper noise chooses different sites on each axis without
    // imprinting a regular raster.
    int moving = gx * gx + gy * gy > 0.0027f;
    int distance = moving ? 13 : phase < 2 ? 6 : 9;
    int tilted = gx != 0 || gy != 0;
    unsigned active = blowing && blow(axis, gx, gy) ? 32 : 0;
    __builtin_memset(summary, 0, sizeof(summary));

    // Steps follow the sweep, lanes and groups lie across it.
    int step = axis ? SIDE : 1, lane = axis ? 1 : SIDE, pitch = axis ? 1 : 512;
    int length = axis ? height : width, span = axis ? width : height;
    int key = (y0 >> 6) * cols + (x0 >> 6) - (axis ? cols : 1);
    Block *before = (axis ? y0 : x0) ? slots[key] : 0;
    FilmRow along = 0, across = 0;
    Indices metallic = {0}, deep = {0}, damped = {0};
    // Follow the rows in memory on both axes. The last group can reach past
    // the edge of the page, where every cell is dry.
    int groups = (span + 3) >> 2;
    for (int outer = 0; outer < (axis ? length : groups); outer++)
        for (int inner = 0; inner < (axis ? groups : length); inner++) {
            int t = axis ? outer : inner, k = 4 * (axis ? inner : outer);
            int i = t * step + k * lane;
            Cell *c = block->cell + i;
            Cell *e = t + 1 < length ? c + step : after ? after->cell + k * lane : 0;
            Flux *flux = &block->flux[k >> 2];
            Indices *run = &block->connected[k >> 2];
            Samples damp = lanes(block->damp + i, lane);
            Samples w = {c->w, c[lane].w, c[2 * lane].w, c[3 * lane].w};
            // Include the next face and incoming flux before skipping
            // dry cells. A dry gap must break every connected bloom path.
            Samples source = w + damp + abs4(flux->w) + abs4(flux->m);
            if (e) source += (Samples){e->w, e[lane].w, e[2 * lane].w, e[3 * lane].w};
            if (!any(source > 0)) {
                *flux = (Flux){0};
                *run = (Indices){0};
                continue;
            }
            unsigned h = tex(axis ? x0 + k : x0 + t, axis ? y0 + t : y0 + k);
            Cells a = load4(c, c + lane, c + 2 * lane, c + 3 * lane);
            // Alternate coordinate directions. Each face integrates two
            // ticks of capillary transport, evaporation still runs every tick.
            Flux in = *flux, out = {0};
            Samples next = a.oil;
            if (e) {
                Cells b = load4(e, e + lane, e + 2 * lane, e + 3 * lane);
                unsigned j = tex(axis ? x0 + k : x0 + t + 1, axis ? y0 + t + 1 : y0 + k);
                Samples drive = blowing ? lanes(gust + i, lane) : four(axis ? gy : gx);
                out = face(&a, &b, raised, drive, spread, h, j, pitch, tooth, mobility, edge);
                next = b.oil;
            }
            *flux = out;
            Samples water = 2 * (in.w - out.w), pigment = 2 * (in.m - out.m);
            Indices wet = (w > 0) | (water != 0) | (pigment != 0);
            Samples film = upper(four(0), w + water);
            Samples mass = upper(four(0), a.m + pigment);
            Indices oil = raised ? a.oil > 0.025f : (Indices){0};
            Samples thin = upper(four(0), 1 - film * 3.25f);
            Samples hollow = sat4(0.48f - lanes(relief + h, pitch) * tooth * 0.54f);
            // Dry paper wicks quickly at first. Once saturated the
            // wash levels, then the exposed film and fibers dry in turn.
            Samples wick = only(~oil & wet, lower(film, absorb * (1 - damp) * (0.008f - 0.003f * thin) *
                                                            (0.8f + 0.4f * hollow)));
            // With no surface film or incoming flux, the pigment is
            // fixed and only the moisture in the paper evaporates.
            Indices fixed = ~wet & (damp > 0);
            damp = sat4(damp + wick * 3.8f - 0.006f * absorb * drying);
            Samples evap = pick(oil, 0.008f + 0.005f * film + 0.006f * thin, 0.0034f + thin * thin * 0.0024f);
            Samples remain = upper(four(0), film - wick - evap * drying);
            Samples bound = a.bound;
            bound *= 1 - only((water > 0) & (w < 0.14f),
                              lower(four(1), water * pick(oil, four(1.2f), 0.58f + 0.55f * damp)));
            Indices held = oil & (mass > bound);
            if (raised && any(held)) {
                // Read the immutable height across this sweep. No
                // extra channels in the common paper-only flux.
                const Cell *p = t ? c - step : before ? before->cell + i + (SIDE - 1) * step : 0;
                Samples prev = p ? (Samples){p->oil, p[lane].oil, p[2 * lane].oil, p[3 * lane].oil} : a.oil;
                Samples grip = pin4(prev, a.oil, next, mass, film, lanes(patch + h, pitch), lanes(basin + h, pitch));
                bound = pick(held, upper(bound, grip), bound);
            }
            // Coarse particles are caught by the same clusters during drying
            // that trapped the first pigment on contact with the brush.
            Samples settle = 0.00025f + 0.0009f * hollow * hollow * hollow + 0.013f * edge * thin * thin * thin;
            if (granulating) {
                const unsigned char *p = block->traps + i;
                settle += 0.0072f / 255 * (Samples){p[0], p[lane], p[2 * lane], p[3 * lane]};
            }
            settle = pick(oil, four(0.0002f), absorb * settle);
            bound += (mass - bound) * lower(four(1), (settle + 0.16f * wick) / (film + 0.045f));
            Indices left = wet & (remain >= 0.0001f);
            remain = only(left, remain);
            a.bound = pick(wet, pick(left, lower(mass, bound), mass), pick(fixed, a.m, a.bound));
            a.w = remain;
            a.m = mass;
            a.r += 2 * (in.r - out.r);
            a.g += 2 * (in.g - out.g);
            a.b += 2 * (in.b - out.b);
            a.metal += 2 * (in.metal - out.metal);

            Indices touched = wet | fixed;
            if (any(touched)) along |= 1ULL << t;
            across |= (FilmRow)bits(touched) << k;
            damped |= left | (damp > 0);
            deep |= remain > 0.29f;
            if (tilted) {
                unsigned sheet = bits((w >= 0.015f) & (remain >= 0.015f));
                if (axis) block->film[t] |= (FilmRow)sheet << k;
                else for (int n = 0; n < 4; n++) block->film[k + n] |= (FilmRow)(sheet >> n & 1) << t;
                float *pool = summary + ((axis ? (t >> 3) * 8 + (k >> 3) : (k >> 3) * 8 + (t >> 3)) * 2);
                pool[0] += sum4(remain);
                pool[1] += sum4(only(left, mass - a.bound));
            }
            if (axis) wasm_v128_store(block->damp + i, (v128_t)damp);
            else for (int n = 0; n < 4; n++) block->damp[i + n * lane] = damp[n];

            if (diffusion > 0) {
                Indices connected = (remain > 0.12f) | (damp > 0.2f);
                if (raised) connected &= a.oil < 0.025f;
                *run = (*run + 1) & connected;
                Indices reach = {reachShift[h], reachShift[h + pitch], reachShift[h + 2 * pitch], reachShift[h + 3 * pitch]};
                reach = (Indices)wasm_i32x4_max((v128_t)(reach + distance), wasm_i32x4_splat(3));
                Indices go = *run > reach;
                if (moving && any(go)) {
                    Samples site = lanes(mottling + h, pitch);
                    go &= (axis ? -site : site) > 0.36f;
                }
                if (any(go)) {
                    // Lanes that stay out of it share a spare cell.
                    static Cell spare;
                    Cell *other[4];
                    float moist[4] = {0};
                    int crossed = 0;
                    for (int n = 0; n < 4; n++) {
                        other[n] = &spare;
                        if (!go[n]) continue;
                        int j = i + n * lane - step * reach[n];
                        Block *from = block;
                        if (t < reach[n]) {
                            from = before;
                            j += step * SIDE;
                            crossed |= 1 << n;
                        }
                        other[n] = &from->cell[j];
                        moist[n] = from->damp[j];
                    }
                    Cells b = load4(other[0], other[1], other[2], other[3]);
                    Samples mixing = lower(four(0.38f), upper(four(0), diffusion * lanes(conductance + h, pitch)));
                    Samples channel = tooth * (lanes(patch + h, pitch) - 0.42f * lanes(relief + h, pitch));
                    bloom(&a, &b, go, damp, read4(moist), mixing, edge, moving, channel);
                    store4(&b, other[0], other[1], other[2], other[3]);
                    if (crossed & bits(b.metal > 0)) flags[key] |= 64;
                }
            }
            metallic |= touched & (a.metal > 0);
            store4(&a, c, c + lane, c + 2 * lane, c + 3 * lane);
        }
    if (after) {
        __builtin_memcpy(after->flux, block->flux, sizeof(block->flux));
        __builtin_memcpy(after->connected, block->connected, sizeof(block->connected));
    }
    if (any(damped)) active |= 16;
    if (any(metallic)) active |= 64;
    if (any(deep)) active |= 256;
    // The four high nibbles are the unchanged margins, in groups of
    // four pixels. Include cells drying on this tick and first contact
    // from the previous tile. A zero rectangle code means full redraw.
    if (along) {
        FilmRow rows = axis ? along : across, columns = axis ? across : along;
        active |= 128;
        // Include damp edges. A later tile can feed them during bloom.
        active |= (columns & 1) | ((rows & 1) << 1) | ((columns >> 63) << 2) | ((rows >> 63) << 3);
        active |= (unsigned)(__builtin_ctzll(columns) >> 2) << 16;
        active |= (unsigned)(__builtin_ctzll(rows) >> 2) << 20;
        active |= (unsigned)(__builtin_clzll(columns) >> 2) << 24;
        active |= (unsigned)(__builtin_clzll(rows) >> 2) << 28;
    }
    return active;
}

// Specialize the axis, and leave the oil out of the paper-only path.
API(flow)
int flow(Block *block, Block *right, Block *below, int x0, int y0, int width, int height, float gx,
         float gy, float absorb, float spread, float tooth, int blowing, int granulating, int phase,
         int cols, float diffusion, float mobility, float edge, float drying, int raised) {
#define SWEEP(axis, raised)                                                                                  \
    solve(axis, raised, block, axis ? below : right, x0, y0, width, height, gx, gy, absorb, spread, tooth,   \
          blowing, granulating, phase, cols, diffusion, mobility, edge, drying)
    if (phase & 1) return raised ? SWEEP(1, 1) : SWEEP(1, 0);
    return raised ? SWEEP(0, 1) : SWEEP(0, 0);
#undef SWEEP
}
