/**
 * Registers <turnix-call>, the finished call window (see ui/call-element.ts).
 *
 *   <script type="module" src="https://turnix.io/embed/v1/turnix-call.js"></script>
 *   <turnix-call public-key="tpk_…" room="my-room"></turnix-call>
 *
 * In an app: `import 'turnix-calls-sdk/ui'` (same file as `turnix-calls-sdk/element`).
 */
import { TurnixCallElement } from './ui/call-element.ts'

export { TurnixCallElement, type CallScreen, type InviteLink, type IssuedToken } from './ui/call-element.ts'
export { computeLayout, gridRects, type Arrangement, type LayoutInput, type LayoutResult, type Rect, type ViewMode } from './ui/layout.ts'

if (typeof customElements !== 'undefined' && !customElements.get('turnix-call')) {
  customElements.define('turnix-call', TurnixCallElement)
}

declare global {
  interface HTMLElementTagNameMap {
    'turnix-call': TurnixCallElement
  }
}
