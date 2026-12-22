import { render } from 'preact'
import { useState } from 'preact/hooks'
import { download } from './files.ts'
import { copyNameError, fileKey, projectStem, suggestedCopy } from './filenames.ts'

// Browsers cannot inspect the Downloads folder. Avoid reusing a suggested
// name within this session, leaving filesystem conflicts to the browser.
const downloaded = new Set<string>()

// Also used by the gallery, storage warnings and the emergency backup
// screen. Keep the calling dialog and any partially entered values intact.
function CopyForm({ initial, original, done }: { initial: string; original?: string; done: (s?: string) => void }) {
  const [name, change] = useState(initial)
  const error = copyNameError(name, original, downloaded)
  return (
    <form class="new-form" onSubmit={e => {
      e.preventDefault()
      if (!error) done(projectStem(name))
    }} onKeyDown={e => e.stopPropagation()}>
      <h2 id="copy-title">Save project copy</h2>
      <label>
        New filename
        <span class="text-row">
          <input type="text" value={name} maxLength={96} onInput={e => change(e.currentTarget.value)}
            autoComplete="off" spellcheck={false} aria-invalid={!!error} aria-describedby="copy-hint" />
          .drip
        </span>
      </label>
      <p class="hint" id="copy-hint" aria-live="polite">
        {error ?? 'Download a separate, editable file. Your original stays unchanged.'}
      </p>
      <div class="copy-actions">
        <button class="secondary" type="button" onClick={() => done()}>Cancel</button>
        <button class="primary" disabled={!!error}>Save copy</button>
      </div>
    </form>
  )
}

function askName(initial: string, original?: string) {
  return new Promise<string | undefined>(resolve => {
    const dialog = document.createElement('dialog')
    dialog.className = 'project-copy'
    dialog.setAttribute('aria-labelledby', 'copy-title')
    document.body.append(dialog)
    const done = (name?: string) => {
      dialog.close()
      render(null, dialog)
      dialog.remove()
      resolve(name)
    }
    dialog.oncancel = () => done()
    render(<CopyForm initial={initial} original={original} done={done} />, dialog)
    dialog.showModal()
    dialog.querySelector('input')?.select()
  })
}

export async function saveCopy(log: string, title: string, original?: string) {
  const initial = suggestedCopy(title, original, downloaded)
  const native = window.webkit?.messageHandlers?.save
  const name = native ? initial : await askName(initial, original)
  if (!name) return
  const file = name + '.drip'
  await download(new Blob([log], { type: 'application/json' }), file, undefined, original)
  if (!native) downloaded.add(fileKey(file))
  return file
}
