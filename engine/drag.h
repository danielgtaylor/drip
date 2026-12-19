// A drag is a conservative exchange between the leading and trailing
// hairs of each tuft. Gather from every tile before returning any oil.
// Contacts round once to float, reservoirs accumulate in double precision.
enum { LANES = 224 };
enum { LOADED_TIP = 1, EMPTY_HAIRS = 2 };
typedef double Pair __attribute__((vector_size(16)));
typedef struct {
    double area, volume, body, rough;
    Pair pigment[2];
} Reservoir;
static inline Pair channels(const float *p) {
    return (Pair)wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(p));
}
static inline void storeChannels(float *p, Pair value) {
    wasm_v128_store64_lane(p, wasm_f32x4_demote_f64x2_zero((v128_t)value), 0);
}
typedef struct { float q, along, lane, take, release, mobile, buried; } DragCell;
static float fiber[FIELD];
static struct {
    double x, y, ux, uy, half, depth, round, force, curl, relief, pressure;
    int lanes, smooth, bristles, wet, mobile;
    float low[LANES], high[LANES], wall[LANES];
    Reservoir pool[LANES][2];
} drag;

API(fiberBuffer) void *fiberBuffer(void) { return fiber; }
API(dragStride) unsigned dragStride(void) { return sizeof(DragCell); }

API(startDrag) void startDrag(double x, double y, double ux, double uy, double half, double depth,
                              double round, double force, double curl, double relief, double pressure,
                              int lanes, int smooth, int bristles) {
    drag.x = x; drag.y = y; drag.ux = ux; drag.uy = uy;
    drag.half = half; drag.depth = depth; drag.round = round;
    drag.force = force; drag.curl = curl; drag.relief = relief;
    drag.pressure = pressure; drag.lanes = lanes; drag.smooth = smooth; drag.bristles = bristles;
    drag.wet = drag.mobile = 0;
    __builtin_memset(drag.pool, 0, sizeof drag.pool);
    for (int i = 0; i <= lanes + 1; ++i) {
        drag.low[i] = __FLT_MAX__;
        drag.high[i] = 0;
        drag.wall[i] = 2;
    }
}

static inline __attribute__((always_inline)) void gather(OilTile *tile, const DragCell *c, int split) {
    unsigned q = (unsigned)c->q, k = (unsigned)c->lane;
    double f = (double)c->lane - k;
    Reservoir *a = &drag.pool[k][split && c->along >= drag.wall[k]];
    Reservoir *b = &drag.pool[k+1][split && c->along >= drag.wall[k+1]];
    a->area += c->release * (1 - f);
    b->area += c->release * f;
    if (!c->mobile) return;
    double older = c->buried, surface = (double)c->mobile - older;
    int old = older ? (int)tile->ground[q][5] : 0;
    double stiff = (surface * (tile->finish[q] & 127) + older * (old & 127)) * c->take;
    double rough = (surface * (tile->finish[q] >> 8) + older * (old >> 8)) * c->take;
    double amount = (double)c->mobile * c->take;
    a->volume += amount * (1 - f); b->volume += amount * f;
    a->body += stiff * (1 - f); b->body += stiff * f;
    a->rough += rough * (1 - f); b->rough += rough * f;
    // The two neighbouring hairs receive the same four-channel mixture.
    // Promote once, then keep both accumulators in double precision.
    for (int i = 0; i < 2; ++i) {
        Pair value = channels(&tile->oils[4*q+2*i]) * surface;
        if (older) value += channels(&tile->ground[q][1+2*i]) * older;
        value *= (double)c->take;
        a->pigment[i] += value * (1 - f);
        b->pigment[i] += value * f;
    }
}

API(gatherOil) int gatherOil(OilTile *tile, int tx, int ty, int x0, int y0, int x1, int y1,
                            int hasGround, int fresh, DragCell *dragCells) {
    unsigned count = 0;
    // A loaded round presses the bed into a wider, smoother footing.
    // Empty smudge tools have no loaded bristle profile.
    const int round = drag.bristles == LOADED_TIP && drag.round > 0.9;
    for (int y = y0; y < y1; ++y) {
        double ry = y + 0.5 - drag.y;
        int left = x0, right = x1;
        clipTip(&left, &right, drag.x, ry, drag.ux, drag.uy, drag.depth);
        clipTip(&left, &right, drag.x, ry, -drag.uy, drag.ux, drag.half);
        for (int x = left; x < right; ++x) {
            double rx = x + 0.5 - drag.x;
            double cross = (ry * drag.ux - rx * drag.uy) / drag.half;
            if (__builtin_fabs(cross) >= 1) continue;
            double along = (rx * drag.ux + ry * drag.uy) / drag.depth;
            double u = along * along + cross * cross * (round ? 0.45 : drag.round);
            if (u >= 1) continue;
            unsigned q = (y - ty) * SIDE + x - tx;
            double h = tile->paint[q].oil;
            double floor = tile->finish[q] & SET_COAT ? h :
                h && hasGround && ((int)tile->ground[q][5] & SET_COAT) ? tile->ground[q][0] : 0;
            int under = fresh && tile->original[q];
            if (under && floor) continue;
            double base = hasGround ? tile->ground[q][0] : 0;
            double mobile = under ? base : greater(0, h - floor);
            if (tile->paint[q].m || tile->paint[q].w) drag.wet = 1;
            if (mobile > 0) drag.mobile = 1;
            double buried = mobile > 0 && !floor ? lesser(mobile, base) : 0;
            double strand = (cross + 1) * drag.half * 0.68 + 2 + drag.curl;
            unsigned t = tex(x, y);
            double pool = patch[t];
            double value, contact = 1;
            double lane = (cross + 1) * 0.5 * drag.lanes;
            if (drag.bristles == EMPTY_HAIRS) {
                // Empty hairs flex together in uneven bundles over the tooth.
                double flex = 1.6 * pool + 0.42 * along;
                lane = lesser(drag.lanes, greater(0, lane + 0.5 * flex));
                double tuft = sample(hair, greater(0, strand + flex));
                value = 0.5 + (tuft - 0.5) * (0.48 + 0.32 * pool);
                contact = clamp01(0.42 + 0.49 * drag.pressure + 0.65 * (tuft - 0.5));
            } else value = sample(hair, strand);
            if (drag.bristles == LOADED_TIP) {
                contact = bristleTouch((cross + 1) * 0.5, drag.pressure, round ? 0.5 : value, round ? 0.16 * pool : pool);
                if (!contact) continue;
            }
            double edge = clamp01((1 - cross * cross) * 2.3);
            double pressure = edge * edge * (3 - 2 * edge) * (1 - u) * (1 - u);
            double grip = lesser(0.97, drag.force * (1 - (tile->finish[q] & 127) * 0.0023));
            double groove = greater(0.08, 1 + drag.relief * (value - 0.5) * 1.52);
            double end = drag.smooth ? 1 : clamp01((1 - u) * 3.1 + value - 0.62 + 0.16 * pool);
            double release = contact * pressure * square(1 + (drag.smooth ? 0.98 : 1.22) * along) *
                             groove * (1 + 0.047 * pool + 0.038 * fiber[t]) * (0.14 + 0.86 * end);
            unsigned k = (unsigned)lane;
            if (!floor) drag.low[k] = drag.low[k+1] = 0;
            else for (unsigned j = k; j <= k + 1; ++j) {
                if (floor > drag.high[j]) {
                    drag.high[j] = floor;
                    drag.wall[j] = mobile < 0.21 ? along : 2;
                } else if (floor == drag.high[j] && mobile < 0.21 && along < drag.wall[j]) {
                    drag.wall[j] = along;
                }
                if (floor < drag.low[j]) drag.low[j] = floor;
            }
            DragCell *c = &dragCells[count++];
            *c = (DragCell){q, along, lane, pressure * grip * contact, release, mobile, buried};
            gather(tile, c, 0);
        }
    }
    return count;
}

// Only a protruding set coat partitions the contact. In that case gather
// again from the cached contacts into the two sides of the barrier.
API(dragState) int dragState(void) {
    int split = 0;
    for (int i = 0; i <= drag.lanes + 1; ++i) {
        if ((double)drag.high[i] - drag.low[i] < 1.35) drag.wall[i] = 2;
        else if (drag.wall[i] < 2) split = 1;
    }
    if (split) __builtin_memset(drag.pool, 0, sizeof drag.pool);
    return drag.wet | (drag.mobile << 1) | (split << 2);
}
API(splitOil) void splitOil(OilTile *tile, const DragCell *dragCells, unsigned count) {
    for (unsigned i = 0; i < count; ++i) gather(tile, &dragCells[i], 1);
}
API(mixOil) void mixOil(void) {
    for (int k = 0; k <= drag.lanes + 1; ++k) {
        for (int j = 0; j < 2; ++j) {
            Reservoir *a = &drag.pool[k][j];
            if (!a->area) continue;
            a->volume /= a->area; a->body /= a->area; a->rough /= a->area;
            for (int i = 0; i < 2; ++i) a->pigment[i] /= a->area;
        }
    }
}

API(returnOil) int returnOil(OilTile *tile, const DragCell *dragCells, unsigned count, int hasGround, int fresh, int film) {
    int hit = 0, wet = 0;
    for (unsigned j = 0; j < count; ++j) {
        const DragCell *c = &dragCells[j];
        unsigned k = (unsigned)c->lane;
        double f = (double)c->lane - k;
        Reservoir *a = &drag.pool[k][c->along >= drag.wall[k]];
        Reservoir *b = &drag.pool[k+1][c->along >= drag.wall[k+1]];
        double l = (1 - f) * c->release, r = f * c->release;
        double incoming = a->volume * l + b->volume * r;
        double mobile = c->mobile, older = c->buried, take = c->take;
        if (!incoming && !mobile) continue;
        hit = 1;
        unsigned q = (unsigned)c->q;
        double h = tile->paint[q].oil;
        int under = fresh && tile->original[q];
        if (under && !hasGround) {
            __builtin_memset(tile->ground, 0, sizeof tile->ground);
            hasGround = 1;
        } else if (!under && (tile->finish[q] & SET_COAT)) {
            hasGround = buryOil(tile, q, h, hasGround);
        }
        if (!under && older) tile->ground[q][0] = older * (1 - take);
        double kept = (under ? mobile : mobile - older) * (1 - take);
        double total = kept + incoming;
        if (total > 0) {
            float *pigment = under ? &tile->ground[q][1] : &tile->oils[4*q];
            for (int i = 0; i < 2; ++i) {
                Pair dye = channels(pigment + 2*i) * kept + a->pigment[i] * l + b->pigment[i] * r;
                storeChannels(pigment + 2*i, dye / total);
            }
            int old = under ? (int)tile->ground[q][5] : tile->finish[q];
            int rough = (int)((((old >> 8) * kept + a->rough * l + b->rough * r) / total) + 0.5);
            int body = (int)((((old & 127) * kept + a->body * l + b->body * r) / total) + 0.5);
            if (under) tile->ground[q][5] = body | (rough << 8);
            else tile->finish[q] = body | (rough << 8);
        }
        if (under) tile->ground[q][0] = total;
        double next = under ? h - mobile + total : h - mobile * take + incoming;
        if (film || tile->paint[q].bound > 0) filmContact[wet++] = (FilmContact){q, next, 0, 0};
        else tile->paint[q].oil = next;
    }
    return hit ? 1 | (hasGround << 1) | (wet << 2) : 0;
}
