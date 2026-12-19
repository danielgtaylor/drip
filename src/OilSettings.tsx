import {
  blades,
  consistencies,
  smears,
  defaultBrush,
  hasBristles,
  wetDrag,
  type Blade,
  type Brush,
  type Smear,
} from './materials.ts'
import { Icon, Range, Switch } from './controls.tsx'
import { loadProfile, pickupOnly, type OilLoad } from './pickup.ts'
import { Blend, Paintbrush, Waves, Slice } from 'lucide'

type Settings = { brush: Brush; change: (part: Partial<Brush>) => void }

type Consistency = keyof typeof consistencies
const presetId = (brush: Brush) =>
  Object.entries(consistencies).find(
    ([, p]) =>
      brush.stiffness === p.stiffness && brush.thickness === p.thickness && brush.texture === p.texture,
  )?.[0]

function formula(id: Consistency) {
  const { texture, stiffness, thickness } = consistencies[id]
  return { texture, stiffness, thickness }
}
export const bladeOrder = Object.keys(blades) as Blade[]
export const consistencyOrder = Object.keys(consistencies) as Consistency[]
export const smearOrder = [...Object.keys(smears), 'scrape'] as (Smear | 'scrape')[]
export const smearMode = (mode: Smear | 'scrape'): Partial<Brush> =>
  mode === 'scrape' ? { scrape: true } : { smear: mode, scrape: false }
export const selectPreset = (index: number) => formula(consistencyOrder[index])

const tips: Record<Blade, [string, string]> = {
  round: ['Round', 'M8 20 5.8 8a6.2 6.2 0 0 1 12.4 0L16 20 12 22Z'],
  diamond: ['Point', 'M12 1 19 14 12 22 5 14Z'],
  square: ['Flat', 'M5 3H19V18L12 22 5 18Z'],
  flex: ['Flex', 'M19 1C19 12 18 19 12 22L6 18C4 12 9 6 19 1Z'],
  comb: ['Comb', 'M4 3H6V7H8V3H11V7H13V3H16V7H18V3H20L19 18 12 22 5 18Z'],
}
const consistenciesShort = ['Soft', 'Body', 'Thick', 'Paste', 'Grit']
export function OilRack({ brush, change }: Settings) {
  const preset = presetId(brush)
  return (
    <div class="oil-rack">
      {brush.shape === 'knife' && (
        <div class="blade-row" role="group" aria-label="Palette knives">
          {bladeOrder.map((id, i) => (
            <button
              aria-label={blades[id] + ' knife'}
              title={blades[id] + ' · ' + (i + 1)}
              aria-pressed={id === brush.blade}
              onClick={() => change({ blade: id })}
            >
              <svg viewBox="0 0 24 26" aria-hidden="true">
                <path d={tips[id][1]} fill="currentColor" opacity=".14" />
                <path
                  d={tips[id][1] + ' M12 22V25'}
                  fill="none"
                  stroke="currentColor"
                  stroke-linejoin="round"
                  stroke-width="1.55"
                />
              </svg>
              {tips[id][0]}
            </button>
          ))}
        </div>
      )}
      <div class="paste-row" role="group" aria-label="Oil consistency">
        {consistencyOrder.map((id, i) => (
          <button
            aria-label={consistencies[id].name}
            title={consistencies[id].name + ' · Shift+' + (i + 1)}
            aria-pressed={id === preset}
            onClick={() => change(formula(id))}
          >
            {consistenciesShort[i]}
          </button>
        ))}
      </div>
    </div>
  )
}

export function SmudgeModes({ brush, change }: Settings) {
  const active = brush.scrape ? 'scrape' : (brush.smear ?? 'bristles')
  const hints = {
    bristles: 'Pull wet oil into strands along your stroke.',
    smooth: 'Blend and level the wet paint under the tip.',
    ripple: 'Push wet paint into repeating waves.',
    scrape: 'Lift the top coat with a clean knife. Set oil stays put.',
  }
  const icons = { bristles: Paintbrush, smooth: Blend, ripple: Waves, scrape: Slice }
  return (
    <div class="smudge-modes">
      <div role="group" aria-label="Oil smudge">
        {smearOrder.map((id, i) => (
          <button
            aria-pressed={active === id}
            title={hints[id] + ' · ' + (i + 1)}
            onClick={() => change(smearMode(id))}
          >
            <Icon i={icons[id]} size={16} />
            {id === 'scrape' ? 'Scrape' : smears[id]}
          </button>
        ))}
      </div>
      <p class="hint">{hints[active]}</p>
    </div>
  )
}
export function PickupStatus({ brush, load }: { brush: Brush; load?: OilLoad }) {
  const hairs = loadProfile(brush, load)
  const full = hairs.reduce((sum, h) => sum + h.amount, 0) / hairs.length
  return (
    <div class="pickup-status">
      <strong>Pickup only</strong>
      <span aria-live="polite">{full > 0 ? `${Math.max(1, Math.round(full * 100))}% full` : 'Empty'}</span>
      <div class="pickup-profile" aria-label="Paint on the bristles" role="img">
        {hairs.map(({ color, amount }) => (
          <i style={{ background: color, height: 100 * Math.sqrt(amount) + '%' }} />
        ))}
      </div>
      <p class="smudge-hint">Dip into wet oil, lift, then paint. Rinse to empty the brush or raise Load for fresh color.</p>
    </div>
  )
}

export function OilSettings({ brush, change }: Settings) {
  const knife = brush.shape === 'knife'
  const pickup = pickupOnly(brush)
  return (
    <div class="oil-settings">
      {hasBristles(brush.shape) && <>
        <Range
          label="Bristle density"
          defaultValue={defaultBrush.bristles!}
          value={brush.bristles}
          set={(bristles) => change({ bristles })}
        />
        <p class="hint">Lower density separates the strands.</p>
      </>}
      <Range
        label="Stiffness"
        defaultValue={defaultBrush.stiffness!}
        value={brush.stiffness}
        set={(stiffness) => change({ stiffness })}
      />
      {knife && (
        <>
          <Range
            label="Blade angle"
            defaultValue={defaultBrush.angle!}
            value={brush.angle}
            min={-60}
            max={60}
            unit="°"
            set={(angle) => change({ angle })}
          />
          <p class="hint">
            Pen tilt also adjusts the blade angle.
          </p>
        </>
      )}
      <Range
        label="Impasto texture"
        defaultValue={defaultBrush.texture!}
        value={brush.texture}
        set={(texture) => change({ texture })}
      />
      <Range
        label={pickup ? 'Pickup strength' : 'Color pickup'}
        defaultValue={defaultBrush.pickup!}
        value={brush.pickup}
        set={(pickup) => change({ pickup })}
      />
      {pickup ? (
        <p class="hint">At 0%, the brush releases the oil it carries without picking up more.</p>
      ) : !['spray', 'tube', 'stipple'].includes(brush.shape) && <>
        <Range
          label="Wet drag"
          defaultValue={knife ? 100 : wetDrag({ ...brush, drag: undefined })}
          onReset={() => change({ drag: undefined })}
          value={brush.drag}
          set={(drag) => change({ drag })}
        />
        <p class="hint">
          Drag shifts the wet oil under the tip.
          {brush.drag !== undefined && <button class="link" onClick={() => change({ drag: undefined })}>Auto drag</button>}
        </p>
      </>}
      {!pickup && hasBristles(brush.shape) && (
        <p class="hint">Set Load to 0% for pickup only.</p>
      )}
      {!pickup && <Switch label="Limited load" value={!!brush.limited} set={(limited) => change({ limited })} />}
    </div>
  )
}
