// Native macOS Liquid Glass, for plugins that put panes of glass under the page

import type {
  TautGlassInsets,
  TautGlassLayer,
  TautGlassPane,
} from '../../shared/TautBridge'

export type GlassInsets = TautGlassInsets
export type GlassPane = TautGlassPane
export type GlassLayer = TautGlassLayer

/** Liquid Glass in Slack's window, with every owner's panes stacked in the order they were first set */
export class Glass {
  private layers = new Map<string, GlassLayer>()

  constructor(private readonly send: (layer: GlassLayer | null) => void) {}

  /** shows `layer` as `owner`'s glass in place of its last one, until the returned function is called */
  set = (owner: string, layer: GlassLayer | null): (() => void) => {
    if (layer) this.layers.set(owner, layer)
    else this.layers.delete(owner)
    this.flush()
    return () => {
      if (this.layers.get(owner) !== layer) return
      this.layers.delete(owner)
      this.flush()
    }
  }

  private flush() {
    if (!this.layers.size) {
      this.send(null)
      return
    }
    const layers = [...this.layers.values()]
    this.send({
      panes: layers.flatMap((layer) => layer.panes ?? []),
      hideWindowButtons: layers.some((layer) => layer.hideWindowButtons),
      keepActive: layers.some((layer) => layer.keepActive),
    })
  }
}
