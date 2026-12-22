import { useEffect, useState } from 'preact/hooks'
import { ArrowDownToLine, Image, Trash2 } from 'lucide'
import { Btn, Icon } from './controls.tsx'
import { saveCopy } from './projectCopy.tsx'
import { discardCache } from './cache.ts'
import { library, type Card } from './library.ts'

export function Gallery({ current, open }: { current?: Card; open: (card: Card) => void }) {
  const [cards, setCards] = useState<Card[]>()
  const [remove, setRemove] = useState<Card>()
  const [error, setError] = useState('')
  const [temporary, setTemporary] = useState(false)
  useEffect(() => {
    async function checkStorage() {
      if (window.webkit?.messageHandlers?.save) return
      try {
        if (await navigator.storage?.persisted?.() === false) setTemporary(true)
      } catch {} // Keep the general backup reminder if the browser can't tell us.
    }
    checkStorage()
    const refresh = () => library.list().then(setCards, () => setError('Couldn’t read the saved paintings.'))
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])

  function caption(card: Card) {
    if (card.id !== current?.id) return new Date(card.saved).toLocaleDateString()
    return card.revision > current.revision ? 'Updated in another tab' : 'Open'
  }

  async function downloadProject(card: Card) {
    try {
      const item = await library.read(card.id)
      if (!item) throw Error()
      await saveCopy(item.log, item.card.name, item.card.sourceName)
    } catch {
      setError('Couldn’t save a project copy. Try reopening My paintings.')
    }
  }
  async function deleteProject(card: Card) {
    try {
      await library.remove(card)
      void discardCache(card.id).catch(() => {})
      setCards(await library.list())
    } catch {
      setError('Couldn’t delete this painting. It may have changed in another tab. Reopen My paintings to check.')
    }
    setRemove(undefined)
  }
  if (remove) return (
    <div class="new-form">
      <p>Delete “{remove.name}” from this device? You can’t undo this.</p>
      {remove.preview && <img class="gallery-preview" src={remove.preview} alt="" />}
      <button class="secondary" onClick={() => setRemove(undefined)}>Keep painting</button>
      <button class="gallery-delete" onClick={() => deleteProject(remove)}>Delete painting</button>
    </div>
  )
  return (
    <>
      <p class="hint">
        {temporary ? 'This browser may clear paintings if space runs low.' : 'Saved on this device.'}{' '}
        Use <b>Save project copy</b> to keep a backup outside Drip.
      </p>
      {error && <p role="alert">{error}</p>}
      {!cards && !error && <p role="status">Loading paintings…</p>}
      {cards?.length === 0 && <p>Your paintings will appear here when you start drawing.</p>}
      <div class="gallery">
        {cards?.map(card => (
          <div key={card.id}>
            <button class="painting" aria-current={current?.id === card.id} onClick={() => open(card)}>
              {card.preview ? <img src={card.preview} alt="" /> : <Icon i={Image} size={32} />}
              <b>{card.name}{card.copy ? ' · Copy' : ''}</b>
            </button>
            <div class="gallery-row">
              <small>{caption(card)}</small>
              <Btn icon={ArrowDownToLine} size={16} label={'Save project copy of ' + card.name} onClick={() => downloadProject(card)} />
              {card.id !== current?.id && <Btn icon={Trash2} size={16} label={'Delete ' + card.name} onClick={() => setRemove(card)} />}
            </div>
          </div>
        ))}
      </div>
    </>
  )
}
