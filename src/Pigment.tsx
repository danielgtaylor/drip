import { useMemo } from 'preact/hooks'
import { hasVisibleFlakes, residueProfile } from './bristles.ts'
import { colorName } from './dialogs.tsx'
import { brushes, type Brush, type Light, type Paper, type Residue, type Shape } from './materials.ts'
import { loadProfile, pickupOnly, type OilLoad } from './pickup.ts'
import { compareRinse } from './swatches.ts'
import './pigment.css'

export const tipLabel = (shape: Shape) =>
  shape === 'knife' ? 'On blade' : shape === 'tube' ? 'In tube' : 'On brush'

type Props = { brush: Brush; light: Light; paper: Paper; stain?: Residue; load?: OilLoad }

export function PigmentComparison({ brush, light, paper, stain, load }: Props) {
  const pickup = pickupOnly(brush)
  const { current, rinsed } = useMemo(() => compareRinse(brush, light, paper, stain, load),
    [brush, light, paper, stain, load])
  const bands = pickup ? loadProfile(brush, load) : stain ? residueProfile(stain, brush.shape) : []
  const metallic = hasVisibleFlakes(bands)
  const averaged = stain && stain.length > 4 && bands.length === 1
  const split = brush.medium === 'oil' && brush.split
  const selected = colorName(brush.color) + (split ? ' + ' + colorName(split) : '')
  const finish = brush.metallic && brush.flakes !== 0
  const match = current === rinsed
  return (
    <div class="pigment-comparison">
      <p>{brushes[brush.shape]} · {pickup ? 'Pickup only' :
        (brush.medium === 'oil' ? 'Load ' : 'Pigment ') + brush.load + '%'}</p>
      {!pickup && <div role="status" aria-atomic="true">
        {selected}{finish && ' · Metallic'}
        <span class="announce">{match ? ' · Both samples match.' : ' · Retained paint changes the stroke.'}</span>
      </div>}
      <div class="pigment-samples">
        <div>
          <strong>With retained paint{metallic && ' · Flakes'}</strong>
          <img src={current} width="212" height="72" alt="Sample with paint left on the tip" />
        </div>
        <div>
          <strong>After rinse{pickup && ' · Empty'}</strong>
          <img src={rinsed} width="212" height="72" alt={pickup ? 'Bare paper' : 'Sample with fresh palette paint'} />
        </div>
      </div>
      <p class="mix-info">{pickup ? 'At zero load, only oil picked up from the painting leaves a mark.' :
        match ? 'Samples match. Try another palette color to see the mix.' :
        averaged ? 'This tip blends leftover bands before mixing in fresh paint.' :
        'Paint left on the tip mixes with your selection.'}
        {!pickup && metallic && !brush.metallic && <span>Flakes carry over even with Metallic off.</span>}
      </p>
      <p class="hint">Same stroke on dry paper. Previewing keeps your brush loaded.</p>
    </div>
  )
}
