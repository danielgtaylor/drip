// Loaded oil brushes. Work in private tile buffers, independent of fluid and lighting passes.
// Keep the geometry and pigment arithmetic in double precision up to the
// same Float32 storage boundaries as the stroke log's original JS brush.
enum { ROUND, FLAT, FILBERT, FAN, DRY, BLADE, WASH };
enum { SET_COAT = 128 };
enum { ROUND_PRESS = 2 };
enum { LOCAL_PICKUP = 2 };
// A round press has no tangent yet. The same scratch holds its 64 x 64
// contact map or the 512 transverse samples of a moving brush.
static float hair[512], profile[1025], tip[1025], tuft[512][4], pickup[N][5];
static float paste[FIELD];
// Allocated on demand beyond any staged fluid blocks.
typedef struct {
    Cell paint[N];
    float oils[N * 4], original[N], ground[N][6];
    unsigned short finish[N];
} OilTile;
API(oilSize) unsigned oilSize(void) { return sizeof(OilTile); }
API(oilBuffer) void *oilBuffer(OilTile *t, unsigned field) {
    void *table[] = { t->paint, t->oils, t->original, t->ground, t->finish };
    return table[field];
}
static struct {
    int shape, first, bristles, coat, smear, collect, legacy, code, px, py;
    double x, y, tx, ty, radius, pressure, prior, expansion, curvature;
    double count, irregular, softness, deflection, load, charge, texture, tooth;
    double reach, skim, force, body, stiffness, bed, ink[4], fine, crest;
    double volume, deposited;
    unsigned contacts, picked;
} brush;

// Let the same JS wake/stain code handle mixed media for both kinds of
// oil tool. Pure oil contacts never have to cross that boundary individually.
typedef struct { double q, next, push, cross; } FilmContact;
static FilmContact filmContact[N];

API(brushBuffer) void *brushBuffer(int i) {
    void *table[] = {hair, profile, tip, tuft, pickup, paste, filmContact};
    return table[i];
}

static inline double lesser(double a, double b) { return a < b ? a : b; }
static inline double greater(double a, double b) { return a > b ? a : b; }
static inline double clamp01(double a) { return lesser(1, greater(0, a)); }
static inline double square(double a) { return a * a; }
static inline double sample(const float *a, double u) {
    unsigned j = (unsigned)u;
    return a[j] + ((double)a[j+1] - a[j]) * (u - j);
}

// Bound a scanline by the two ends of the moving tip. The true contact
// still uses the individual hair's reach. Round outwards to include rims.
static inline void clipTip(int *left, int *right, double x, double dy, double tx, double ty, double radius) {
    if (__builtin_fabs(tx) < 0.1) return;
    double center = x - 0.5 - dy * ty / tx;
    double half = radius / __builtin_fabs(tx);
    int lo = (int)(center - half), hi = (int)(center + half) + 1;
    if (lo > *left) *left = lo;
    if (hi < *right) *right = hi;
}

// Pressure recruits more hairs. The individual tip profiles are seeded
// once per stroke and shared by deposition and drag.
static inline double bristleTouch(double s, double pressure, double strand, double tooth) {
    double lift = sample(tip, lesser(1023.99, s * 1024));
    return clamp01(0.45 + 3.9 * (pressure - lift) + 1.24 * (strand - 0.5) + 0.68 * tooth);
}

// Match bury() in oil.ts. Keep the first set coat intact, even if the
// brush lays down several fresh coats before the next scrape.
static inline int buryOil(OilTile *tile, unsigned q, double height, int hasGround) {
    if (!hasGround) {
        if (height <= 0) return 0;
        __builtin_memset(tile->ground, 0, sizeof tile->ground);
    }
    if (!((int)tile->ground[q][5] & SET_COAT)) {
        tile->ground[q][0] = greater(0, height);
        for (int k = 0; k < 4; ++k) tile->ground[q][1+k] = tile->oils[4*q+k];
        tile->ground[q][5] = tile->finish[q];
    }
    return 1;
}

API(loadBrush) void loadBrush(int shape, int first, int bristles, int coat, int smear,
                              int collect, int legacy, int code, int px, int py,
                              double x, double y, double tx, double ty, double radius,
                              double pressure, double prior, double expansion, double curvature,
                              double count, double irregular, double softness, double deflection,
                              double load, double charge, double texture, double tooth,
                              double size, double thickness, double stiffness, double bed,
                              double red, double green, double blue, double metal) {
    brush.shape = shape; brush.first = first; brush.bristles = bristles;
    brush.coat = coat; brush.smear = smear; brush.collect = collect;
    brush.legacy = legacy; brush.code = code; brush.px = px; brush.py = py;
    brush.x = x; brush.y = y; brush.tx = tx; brush.ty = ty; brush.radius = radius;
    brush.pressure = pressure; brush.prior = prior; brush.expansion = expansion;
    brush.curvature = curvature; brush.count = count; brush.irregular = irregular;
    brush.softness = softness; brush.deflection = deflection; brush.load = load;
    brush.charge = charge; brush.texture = texture; brush.tooth = tooth;
    brush.reach = lesser(178, (bristles ? size / 2 : radius) * 0.68);
    brush.skim = bristles ? clamp01(1 - pressure * 1.85) : 0;
    brush.force = pressure - 0.36 * (1 - charge);
    brush.body = (0.27 + thickness * 4.35) * load * (0.44 + 0.56 * pressure) * (1 - brush.skim);
    if (bristles && shape == ROUND) {
        // At low loads the colour still marks the canvas, but the paste
        // that makes the shoulders stand proud has mostly run out.
        brush.fine = clamp01((5 - radius) / 3.6);
        brush.crest = 0.18 + 0.82 * square(load);
        brush.body *= brush.crest * (1 - (0.79 - 0.71 * brush.fine) * brush.skim);
        // The loaded point carries a bead before the hairs spread. Light
        // pressure reduces the area of contact more than its thickness.
        if (first == ROUND_PRESS)
            brush.body = (0.27 + thickness * 4.35) * load * brush.crest *
                         (0.41 + 0.59 * pressure) * clamp01(0.02 + 6 * square(pressure) + 0.2 * brush.fine);
    }
    brush.stiffness = 0.68 + 0.52 * stiffness;
    brush.bed = lesser(5.2, bed * (shape == BLADE ? 0.62 : 0.54));
    brush.ink[0] = red; brush.ink[1] = green; brush.ink[2] = blue; brush.ink[3] = metal;
    brush.volume = brush.deposited = 0;
    brush.contacts = brush.picked = 0;
    if (collect) __builtin_memset(pickup, 0, (collect == LOCAL_PICKUP && first == ROUND_PRESS ? N : 512) * sizeof pickup[0]);
}

API(brushVolume) double brushVolume(void) { return brush.deposited; }
API(brushPicked) int brushPicked(void) { return brush.picked; }
API(brushBed) double brushBed(void) { return brush.contacts ? brush.volume / brush.contacts : -1; }

// Return zero on a miss, otherwise bit 0 marks contact, bit 1 a retained
// coat and the upper bits count the film contacts to finish on the host.
static inline __attribute__((always_inline)) int sweepOil(OilTile *tile, int tx, int ty, int x0, int y0, int x1, int y1,
                                                          int hasGround, int film, int plain, int round, int moving) {
    // Most contacts are moving loaded rounds or flats. Resolve the tool
    // and stroke format once, outside the per-hair contact calculation.
    const int coat = moving || brush.coat, smear = moving || brush.smear;
    const int first = moving ? 0 : brush.first, bristles = moving || brush.bristles;
    const int legacy = !moving && brush.legacy, mode = moving ? LOCAL_PICKUP : brush.collect;
    const double prior = moving ? 0 : brush.prior;
    const int shape = round ? ROUND : moving ? FLAT : brush.shape, blade = shape == BLADE, sparse = shape == DRY || shape == FAN;
    const double r = brush.radius, pressure = brush.pressure;
    const int start = first && !blade && shape != FLAT;
    const int press = round && first == ROUND_PRESS;
    const double point = press ? clamp01(0.12 + 1.82 * pressure + 0.7 * brush.fine) : 1;
    const double depth = shape == ROUND || shape == WASH ? 2.6 : shape == FILBERT ? 5 : 7.5;
    int hit = 0, wet = 0;
    for (int y = y0; y < y1; ++y) {
        double dy = (y + 0.5 - brush.y) / r;
        int left = x0, right = x1;
        // 1 / sqrt(7.8) plus half a hair's maximum offset for a round,
        // or the full 1.27 extension divided by sqrt(7.5) for a flat.
        if (moving) clipTip(&left, &right, brush.x, y + 0.5 - brush.y, brush.tx, brush.ty,
                            r * (round ? 0.525 + 0.07 * brush.skim : 0.465));
        for (int x = left; x < right; ++x) {
            double dx = (x + 0.5 - brush.x) / r;
            double along = dx * brush.tx + dy * brush.ty;
            double cross = dy * brush.tx - dx * brush.ty, across = cross * cross;
            double d = dx * dx + dy * dy;
            double trace = cross;
            if (round) {
                if (d >= 1.45 || (!start && __builtin_fabs(along) > 0.65)) continue;
                // Signed distance to the arc of the brush. Work in the
                // tangent frame before varying the reach of a tuft.
                double k = brush.curvature;
                double chord = 2 * cross - k * d;
                trace = chord / (1 + __builtin_sqrt(greater(0, 1 - k * chord)));
                if (!start) {
                    double value = sample(hair, clamp01(0.5 + 0.5 * trace) * brush.reach);
                    along += (value - 0.5) * (0.33 + 0.14 * brush.skim);
                    d = trace * trace + along * along * 0.55;
                }
            } else if (smear && coat && d < 1.76) {
                double root = lesser(508, greater(0, (cross + 1.5) * brush.reach));
                along /= 0.76 + 0.51 * sample(hair, root);
                d = across + along * along;
            }
            // Outside the trailing feather the loaded tip exerts no force.
            // Older recordings still need the leading surface height here.
            double length = blade ? square(along + cross * 0.28) * 10 : along * along * (round ? 7.8 : depth);
            if (coat && !start && length >= 1) continue;
            switch (shape) {
                case FLAT: d = greater(across, along * along * 5.5); break;
                case BLADE: d = greater(across, length); break;
                case FILBERT: d = across + along * along * 3.2; break;
                case FAN: d = across * 0.72 + square(along + across * 0.36) * 6.5; break;
                case DRY: d = across + along * along * 2; break;
            }
            unsigned h = tex(x, y);
            double tooth = relief[h] * brush.tooth, pool = patch[h];
            if (press) d /= square(point);
            d += brush.irregular * (tooth * 0.58 + pool * 0.74) * (round ? 0.43 : 1);
            if (d >= 1) continue;
            unsigned q = (y - ty) * SIDE + x - tx;
            double height = tile->paint[q].oil;
            if (!round) trace = cross - 0.5 * brush.curvature * along * along;
            double s = clamp01(trace * (shape == FAN ? 0.42 : 0.5) + 0.5);
            double flex = 0.18 * pool + 0.02 * tooth + cross * (1 - pressure) * 0.72;
            if (sparse && smear) {
                unsigned k = (unsigned)(s * brush.count * 0.24);
                flex += brush.deflection * (0.18 + 0.43 * hair[k+51]) +
                        (0.25 + 0.55 * __builtin_fabs(cross)) * (0.35 * pool + 0.19 * tooth);
            }
            double pos = lesser(510.99, greater(0, (s * brush.count + 0.17 * along + flex + 0.25) * 1.98));
            unsigned j = (unsigned)pos;
            double strand = sample(hair, round ? 91 + s * brush.reach : pos), bristle = 1;
            if (sparse) {
                bristle = clamp01((strand - (shape == FAN ? 0.39 : 0.44) + tooth * 0.11) * 3);
                if (smear)
                    bristle = clamp01(bristle + lesser(0, tooth * 0.51 + pool * 0.43 + pressure * 0.24 - 0.09));
                if (!bristle && height <= 0.025) continue;
            }
            double touch = 1;
            if (press) {
                // There is no direction of travel yet. Seat a tuft on
                // the tooth instead of combing a horizontal line across it.
                touch = clamp01(1.05 + pressure - d * 0.82 + tooth * 0.32 + pool * 0.23);
            } else if (round && start) {
                touch = clamp01(pressure * 2 - 0.52 * d + 0.07 * tooth);
            } else if (round) {
                touch = bristleTouch(s, brush.force, 0.5 + 0.57 * (strand - 0.5),
                                     (tooth * 0.36 + pool * 0.26) * (1 + 0.65 * brush.skim));
                touch += (1 - touch) * brush.fine;
                if (!touch) continue;
            } else if (bristles) {
                touch = bristleTouch(s, brush.force, strand, (tooth + 0.42 * pool) * (1 + brush.skim));
                if (!touch) continue;
            }
            if (!coat && along > 0.08) {
                brush.volume += height;
                ++brush.contacts;
            }
            double edge = clamp01((1 - d) / brush.softness);
            double last = prior ? clamp01((1 - d * brush.expansion) / brush.softness) : 0;
            double strength = greater(0, (0.22 + 0.78 * pressure) * edge - (0.22 + 0.78 * prior) * last);
            double feather = start ? clamp01(1 - d * d) : square(clamp01(1 - length));
            if (press) {
                strength = (0.56 + 0.44 * pressure) * edge;
                feather = clamp01(1 - 0.27 * d);
            }
            if (!strength || !feather) continue;

            // The crown of each tuft leaves a ridge and a lip. Broken
            // paste and the tooth of the sheet interrupt individual hairs.
            double u = s * 1024 + (pool * 330 + brush.deflection * 180 * (1 - across)) / r * (round ? 0.3 : 1);
            double section = sample(profile, lesser(1023.99, greater(0, u)));
            double flank = round ? (start ? __builtin_sqrt(greater(0, d)) : __builtin_fabs(trace)) + 0.007 * pool + 0.002 * tooth :
                                  __builtin_fabs(cross) + 0.046 * pool + 0.016 * tooth;
            double lip = clamp01(1 - __builtin_fabs(flank - (blade ? 0.918 : round ? 0.89 : 0.855)) *
                                     (blade ? 14 : round ? 12 : 7));
            double ridges;
            if (round) {
                double edgeRise = clamp01(0.62 - 0.9 * brush.curvature * trace);
                double interior = start ? 0 : 0.84 * (section - 1) + 0.21 * (strand - 0.5);
                if (press) interior = 0.11 * (section - 1) + 0.13 * pool;
                ridges = 1 + (interior + (0.56 + 1.05 * edgeRise) * lip) * brush.crest;
                ridges *= 0.54 + 0.46 * touch;
            } else if (bristles)
                ridges = (0.52 + 0.48 * section + 0.42 * (strand - 0.5)) * (0.58 + 0.42 * touch) *
                         (sparse ? 0.24 + 0.91 * bristle : 1);
            else if (blade) ridges = 0.9 + 0.07 * cross + 0.057 * section + 0.092 * strand;
            else if (sparse) ridges = 0.18 + 0.92 * bristle * section;
            else ridges = (first && shape == ROUND ? 1 : section) + 0.23 * (strand - 0.5);
            double cluster = brush.texture ? paste[tex(x + brush.px, y + brush.py)] : 0;
            double broken = clamp01((flank - 0.72) * 4);
            double rough = brush.texture * (0.38 + 0.62 * brush.texture + 0.55 * broken);
            if (round) rough *= 0.58 + 0.42 * brush.texture;
            double crag = clamp01(0.5 + cluster * 2.8) - 0.5 + 0.51 * cluster;
            double target = brush.body * (ridges + (blade ? 0.57 : round ? 0 : 0.26) * lip) *
                            greater(0.04, 1 + (blade ? 0.053 : round ? 0.036 : 0.102) * (pool - 0.27 * tooth) + rough * crag * 0.79);
            double chip = clamp01(1 - broken * (0.2 + 0.92 * tooth + 0.75 * pool - rough * crag) * (round ? 0.46 : 1));
            if (rough > 0.28) chip *= clamp01(1.9 + rough * (cluster * 3.25 - 0.35));
            if (brush.charge < 0.68 && height < 0.04)
                chip *= clamp01(2.72 * brush.charge - 0.66 + 0.63 * strand + 0.49 * tooth + 0.57 * cluster);
            if (round) chip *= touch * clamp01(1 + brush.skim * (tooth * 0.32 + 0.26 * strand - 0.2));
            else if (bristles) chip *= touch * clamp01(1 + brush.skim * (tooth + 0.56 * strand - 0.67));
            double push = clamp01(feather * strength * chip * (first ? 0.98 : blade || round ? 0.89 : 0.72));
            if (!push) continue;

            // Comb only the fresh skin. A set coat supports the new paint
            // without contributing any of its colour to the tuft.
            int locked = tile->finish[q] & SET_COAT;
            const int fresh = !coat || !tile->original[q];
            double goal;
            if (coat) {
                double foot = smear && !sparse && !round
                    ? clamp01((1 - flank + 0.015 * tooth + (strand - 0.5) * 0.042) * greater(5, r * 0.27)) : 1;
                if (!foot) continue;
                // With one colour on a previously oil-free tile, every
                // touched hair carries exactly the pigment already here.
                // Height and the displacement of any wash still run as usual.
                if (moving && plain) {
                    tile->original[q] = 1;
                    double next = height + (target * foot * brush.stiffness - height) * push;
                    hit = 1;
                    if (next > height) tile->finish[q] = brush.code;
                    brush.deposited += greater(0, next - height);
                    // The regular blend into empty paint normalizes -0
                    // (a fully reflective pigment channel) to +0.
                    if (!height) wasm_v128_store(&tile->oils[4*q], wasm_f32x4_abs(wasm_v128_load(tuft[0])));
                    if (film || tile->paint[q].w > 0 || tile->paint[q].bound > 0)
                        filmContact[wet++] = (FilmContact){q, next, push, cross};
                    else tile->paint[q].oil = next;
                    continue;
                }
                if (!tile->original[q]) {
                    tile->original[q] = height + 1;
                    hasGround = buryOil(tile, q, height, hasGround);
                }
                double substrate = smear && !(hasGround && ((int)tile->ground[q][5] & SET_COAT))
                    ? (hasGround ? tile->ground[q][0] : 0) : (double)tile->original[q] - 1;
                goal = substrate + target * foot * brush.stiffness;
            } else {
                goal = target + brush.bed * (blade ? 1 + 0.5 * lip : 0.74 + 0.26 * ridges);
            }
            // Re-evaluate this one impression from the pre-stroke bed.
            // Subtracting the previous pressure here underfills the core
            // and bakes each expanding rim into a translucent ring.
            double under = press && prior ? (double)tile->original[q] - 1 : height;
            double next = under + (goal - under) * push;
            if (coat && smear && locked && next <= height) continue;
            hit = 1;
            if (coat && next > height) tile->finish[q] = brush.code;
            brush.deposited += press ? next - height : greater(0, next - height);
            double contact = blade ? 1.42 : round && start ? 1 : sparse ? 0.08 + 1.25 * bristle :
                clamp01((section - 0.43 + 0.12 * pool + 0.07 * strand) * 2.8) * 1.65;
            int setBase = press && hasGround && ((int)tile->ground[q][5] & SET_COAT) && under <= tile->ground[q][0] + 0.0001;
            double mix = under < 0.005 || (smear && (locked || setBase)) ? 1 : clamp01(push * contact * brush.load);
            double available = smear && hasGround && ((int)tile->ground[q][5] & SET_COAT)
                ? under - tile->ground[q][0] : height;
            // The leading hairs see the mobile bed below this stroke.
            // Never recirculate the fresh skin or sample a fixed ground.
            const int buried = round && coat && !(hasGround && ((int)tile->ground[q][5] & SET_COAT));
            if (buried) available = hasGround ? tile->ground[q][0] : 0;
            // A local tuft samples just the strip it has newly reached.
            // Include the sides swept out on turns and pressure changes.
            // On a stationary squeeze we rebuild the entire impression
            // from the buried bed, including the pigment on the hairs.
            const int localPickup = mode == LOCAL_PICKUP;
            const int collect = localPickup ? fresh || (press && buried) : along > 0.05;
            if (mode && !locked && available > 0.05 && collect) {
                double weight = lesser(available, 6) * strength *
                    (localPickup ? chip * (sparse ? bristle : 1) : along);
                const float *pigment = buried ? &tile->ground[q][1] : &tile->oils[4*q];
                unsigned bin = j;
                if (press && localPickup) {
                    unsigned u = (unsigned)lesser(SIDE - 1, greater(0, (dx + 1) * SIDE * 0.5));
                    unsigned v = (unsigned)lesser(SIDE - 1, greater(0, (dy + 1) * SIDE * 0.5));
                    bin = v * SIDE + u;
                }
                for (int k = 0; k < 4; ++k) pickup[bin][k] += pigment[k] * weight;
                pickup[bin][4] += weight;
                brush.picked = 1;
            }
            for (int k = 0; k < 4; ++k) {
                double local = tile->oils[4*q+k], held = tuft[j][k];
                if (press && prior && hasGround && buried) local = tile->ground[q][1+k];
                tile->oils[4*q+k] = local + (held - local) * mix;
                if (legacy) {
                    double carry = height > 0.08 ? clamp01(height * 0.009) * push * (1.12 - 0.78 * brush.load) : 0;
                    tuft[j][k] = held + carry * (local - held) + (brush.ink[k] - held) * 0.042 * brush.load;
                }
            }
            if (film || tile->paint[q].w > 0 || tile->paint[q].bound > 0) {
                // Only newly displaced volume may push the surface film.
                double flow = press && prior ? greater(0, next - height) / greater(0.001, goal - height) : push;
                filmContact[wet++] = (FilmContact){q, next, lesser(1, flow), cross};
            } else tile->paint[q].oil = next;
        }
    }
    return hit ? 1 | (hasGround << 1) | (wet << 2) : 0;
}

API(oilTile) int oilTile(OilTile *tile, int tx, int ty, int x0, int y0, int x1, int y1, int hasGround, int film, int plain) {
    // Specialize once per tile to keep arc geometry out of the other tips.
    if (!brush.first && !brush.prior && brush.bristles && brush.coat && brush.smear &&
        !brush.legacy && brush.collect == LOCAL_PICKUP) {
        if (brush.shape == ROUND) return sweepOil(tile, tx, ty, x0, y0, x1, y1, hasGround, film, plain, 1, 1);
        if (brush.shape == FLAT) return sweepOil(tile, tx, ty, x0, y0, x1, y1, hasGround, film, plain, 0, 1);
    }
    if (brush.bristles && brush.shape == ROUND) return sweepOil(tile, tx, ty, x0, y0, x1, y1, hasGround, film, plain, 1, 0);
    return sweepOil(tile, tx, ty, x0, y0, x1, y1, hasGround, film, plain, 0, 0);
}
