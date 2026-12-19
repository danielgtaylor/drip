// Built-in paintings are available offline in the Mac app.
export type Example = { file: string; name: string; hint: string }

export const examples: Example[] = [
  {
    file: 'Backruns.drip',
    name: 'Backruns',
    hint: 'Tap Wet into a wash as it loses its sheen for a pale center and a darker rim.',
  },
  {
    file: 'Silk.drip',
    name: 'Silk',
    hint: 'Wet-on-wet blending that keeps moving. Use the clock to pause it.',
  },
  {
    file: 'Rainfall.drip',
    name: 'Rainfall',
    hint: 'Watch a run fan out on damp paper. Tilt sideways while it moves.',
  },
  {
    file: 'Carry.drip',
    name: 'Carry',
    hint: 'Run a yellow brush through wet blue, then start a new line and watch the green give way to yellow.',
  },
  {
    file: 'Spillway.drip',
    name: 'Spillway',
    hint: 'Water over impasto. It pools against thick ridges and runs over thinner paint.',
  },
  {
    file: 'Skylight.drip',
    name: 'Skylight',
    hint: 'Pause the clock, choose Light and drag the lamp slowly around the rim of the dial.',
  },
  {
    file: 'Gilt.drip',
    name: 'Gilt',
    hint: 'Metallic oil on black cotton. Move the lamp under Light to see the gold catch it.',
  },
  {
    file: 'Porcelain.drip',
    name: 'Porcelain',
    hint: 'Move Light low across the folds, then try Oil → Palette knife and pull a short arc.',
  },
]

// The Mac app loads one self-contained document and can't fetch, so the
// projects are inlined in the main chunk. Only the Vite build calls this.
const sources = () =>
  import.meta.glob<string>('./examples/*.drip', { query: '?raw', import: 'default', eager: true })

const opened = new WeakMap<File, Example>()
export function exampleFile(e: Example) {
  const f = new File([sources()['./examples/' + e.file]], e.file, { type: 'application/json' })
  opened.set(f, e)
  return f
}
export const exampleFor = (f: File) => opened.get(f)
