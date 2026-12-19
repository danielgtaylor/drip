// Pickup only. Each bundle exchanges finite amounts of oil, optical
// density, flake content and finish. The complete footprint is measured
// before distributing the load, even when it straddles several tiles.
enum { BUNDLES = 52, CHANNELS = 7 };
typedef struct {
    unsigned short pixel, bundle;
    float weight;
} PickupHit;
static struct {
    double held[BUNDLES][CHANNELS], incoming[BUNDLES][CHANNELS];
    double release[BUNDLES], area[BUNDLES], spent[BUNDLES];
    double capacity, strength, size, tooth, grain;
    double x, y, tx, ty, radius, half, force;
    int shape;
    float bed[N][2]; // original mobile height, peak contact so far
} transfer;

API(pickupBuffer) void *pickupBuffer(unsigned i) {
    void *buffers[] = {transfer.held, transfer.release, transfer.bed};
    return buffers[i];
}

API(startPickup) void startPickup(int shape, double x, double y, double tx, double ty, double radius,
                                  double force, double size, double tooth, double grain,
                                  double capacity, double strength) {
    transfer.x = x; transfer.y = y;
    transfer.tx = tx; transfer.ty = ty;
    transfer.radius = radius; transfer.half = radius * (shape == FAN ? 1.32 : 1);
    transfer.shape = shape; transfer.force = force; transfer.size = size;
    transfer.tooth = tooth; transfer.grain = grain;
    transfer.capacity = capacity; transfer.strength = strength;
    __builtin_memset(transfer.incoming, 0, sizeof transfer.incoming);
    __builtin_memset(transfer.area, 0, sizeof transfer.area);
    __builtin_memset(transfer.spent, 0, sizeof transfer.spent);
}

API(measurePickup) unsigned measurePickup(PickupHit *hits, int left, int top, int right, int bottom) {
    unsigned count = 0;
    int shape = transfer.shape;
    double tx = transfer.tx, ty = transfer.ty;
    for (int y = top; y < bottom; ++y) {
        double dy = y + .5 - transfer.y;
        int lo = left, hi = right;
        clipTip(&lo, &hi, transfer.x, dy, tx, ty, transfer.radius * (shape == ROUND ? .88 : .62));
        for (int x = lo; x < hi; ++x) {
            double dx = x + .5 - transfer.x;
            double cross = (dy * tx - dx * ty) / transfer.half;
            if (__builtin_fabs(cross) >= 1) continue;
            double along = __builtin_fabs((dx * tx + dy * ty) / transfer.radius);
            if (along > (shape == ROUND ? .88 : .62)) continue;
            unsigned i = tex(x, y);
            double u = (cross + 1) * .5;
            double h = sample(hair, 92 + u * transfer.size * .9);
            double fiber = relief[i] * transfer.tooth;
            double press = bristleTouch(u, transfer.force, h, fiber);
            if (!press) continue;
            double reach = .29 + .12 * h;
            if (shape == ROUND) reach = (.71 + .15 * h) * __builtin_sqrt(1 - cross * cross);
            if (shape == FILBERT) reach = (.48 + .12 * h) * __builtin_sqrt(1 - cross * cross);
            if (shape == FAN) reach *= .82;
            if (along >= reach) continue;
            double fringe = clamp01((reach - along) / .22);
            double contact = (shape == DRY || shape == FAN)
                ? clamp01((h + .25 * fiber - (shape == DRY ? .43 : .33)) * 3) : 1;
            float weight = press * fringe * fringe * contact *
                (.36 + .64 * sample(profile, lesser(1023.99, u * 1024))) *
                (.7 + .6 * h) * clamp01(.82 + transfer.grain * fiber + .36 * patch[i]);
            if (!weight) continue;
            unsigned k = (unsigned)lesser(BUNDLES - 1, u * BUNDLES);
            hits[count++] = (PickupHit){(y & 63) * SIDE + (x & 63), k, weight};
            transfer.area[k] += weight;
        }
    }
    return count;
}

// Cap the thickness after switching from a large brush to a much smaller one.
API(spreadPickup) void spreadPickup(void) {
    for (unsigned k = 0; k < BUNDLES; ++k) {
        if (transfer.area[k] > 0) {
            transfer.release[k] = lesser(transfer.release[k] / transfer.area[k],
                                         3 / greater(1, transfer.held[k][0]));
            // Share the empty space by contact weight too. Filling it in
            // scan order would leave a step at the edge of the first tile.
            transfer.area[k] = greater(0, transfer.capacity - transfer.held[k][0]) / transfer.area[k];
        }
    }
}

API(exchangePickup) unsigned exchangePickup(OilTile *tile, PickupHit *hits, unsigned count, int ground, int film) {
    unsigned changed = 0, wet = 0;
    for (unsigned i = 0; i < count; ++i) {
        unsigned q = hits[i].pixel, k = hits[i].bundle;
        Cell *cell = &tile->paint[q];
        unsigned code = tile->finish[q];
        double height = cell->oil;
        double available = code & SET_COAT ? 0 : greater(0, height - (ground ? tile->ground[q][0] : 0));
        double *held = transfer.held[k], *incoming = transfer.incoming[k];
        double fraction = transfer.release[k] * hits[i].weight, give = fraction * held[0];
        if (!available && (float)(height + give) == height) continue;

        // Only deeper contact with the original wet bed can charge a
        // bundle. Passing over its own trail cannot refill the brush.
        float *bed = transfer.bed[q];
        if (!bed[1]) bed[0] = available;
        double contact = lesser(.86, hits[i].weight * transfer.strength);
        double room = transfer.area[k] * hits[i].weight;
        double take = lesser(lesser(available, room), bed[0] * greater(0, contact - bed[1]));
        bed[1] = greater(contact, bed[1]);
        if (!take && !give) continue;
        changed |= 1;
        if (code & SET_COAT) {
            ground = buryOil(tile, q, height, ground);
            if (ground) changed |= 2;
        }
        double keep = available - take, total = keep + give;
        for (unsigned c = 0; c < 4; ++c) {
            float *color = &tile->oils[q * 4 + c];
            incoming[c + 1] += *color * take;
            if (total) *color = (*color * keep + fraction * held[c + 1]) / total;
        }
        unsigned stiffness = code & 127, roughness = code >> 8;
        incoming[0] += take;
        incoming[5] += stiffness * take;
        incoming[6] += roughness * take;
        if (give) {
            unsigned s = (unsigned)((stiffness * keep + fraction * held[5]) / total + .5);
            unsigned r = (unsigned)((roughness * keep + fraction * held[6]) / total + .5);
            tile->finish[q] = s | (r << 8);
            transfer.spent[k] += fraction;
        }
        double next = height + give - take;
        if (film || cell->w || cell->m) {
            double push = clamp01((give - take) / (1 + (double)cell->w));
            filmContact[wet++] = (FilmContact){q, next, push, k < BUNDLES / 2 ? -1 : 1};
        } else cell->oil = next;
    }
    return changed | (wet << 2);
}

API(finishPickup) void finishPickup(void) {
    for (unsigned k = 0; k < BUNDLES; ++k) {
        double remain = greater(0, 1 - transfer.spent[k]);
        for (unsigned c = 0; c < CHANNELS; ++c)
            transfer.held[k][c] = transfer.held[k][c] * remain + transfer.incoming[k][c];
    }
}
