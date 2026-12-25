// Coalesce an expensive redraw. Requests while hidden cost nothing until
// the result can be seen, and none runs while a stroke is being drawn.
export class Deferred {
  private pending = false
  private visible = false
  private timer?: ReturnType<typeof setTimeout>
  private run: () => void
  private busy: () => boolean
  private delay: number

  constructor(run: () => void, busy: () => boolean, delay: number) {
    this.run = run
    this.busy = busy
    this.delay = delay
  }
  request() {
    this.pending = true
    if (this.visible) this.timer ??= setTimeout(this.fire, this.delay)
  }
  cancel() {
    this.pending = false
    clearTimeout(this.timer)
    this.timer = undefined
  }
  show(visible: boolean) {
    this.visible = visible
    if (visible && this.pending && this.timer === undefined) this.fire()
  }
  private fire = () => {
    this.timer = undefined
    if (!this.pending || !this.visible) return
    if (this.busy()) {
      this.timer = setTimeout(this.fire, this.delay)
      return
    }
    this.pending = false
    this.run()
  }
}
