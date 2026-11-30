import { useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * Layer 3 (floating) items pinned to the bottom-right corner share one column instead of each being fixed at
 * right 16 / bottom 16 and covering one another. The host stays above the mobile global buttons and beside the
 * open assistant rail (styles in control-surfaces.css, `.dovun-corner-stack`).
 * `slot` fixes the order from the bottom up: sync notice, focus timer, upload progress.
 */
const order = { sync: 1, focus: 2, upload: 3 } as const;

let host: HTMLElement | null = null;
function getHost() {
  if (typeof document === 'undefined') return null;
  if (!host || !host.isConnected) {
    host = document.createElement('div');
    host.className = 'dovun-corner-stack';
    host.dataset.testid = 'corner-stack';
    document.body.appendChild(host);
  }
  return host;
}
const subscribe = () => () => undefined;

export function CornerStackItem({ slot, children }: { slot: keyof typeof order; children: ReactNode }) {
  const target = useSyncExternalStore(subscribe, getHost, () => null);
  if (!target) return null;
  return createPortal(<div className="dovun-corner-item" data-corner-slot={slot} style={{ order: order[slot] }}>{children}</div>, target);
}
