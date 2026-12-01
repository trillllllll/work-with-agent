import type { ReactNode, RefObject } from 'react';
import { Modal } from '@/components/ui/modal.js';
import type { NavigationDrawerMotion } from '@/lib/navigation-drawer-motion.js';

export type MobileContextDrawer = {
  region: RefObject<HTMLDivElement | null>;
  visible: boolean;
  open: () => void;
  openGlobal: () => void;
  close: () => void;
  motion: NavigationDrawerMotion;
};

/** Both mobile drawers use the same modal, focus handling and progressive backdrop. */
export function MobileNavigationDrawer({ title, motion, children, onCloseAutoFocus }: {
  title: string; motion: NavigationDrawerMotion; children: ReactNode; onCloseAutoFocus?: (event: Event) => void;
}) {
  return <Modal motion="none" title={title} onClose={() => motion.close()} onCloseAutoFocus={onCloseAutoFocus}
    onInteractOutside={event => event.preventDefault()} ref={motion.setSheet} data-side={motion.side}
    className="assistant-navigation-sheet" overlayClassName="assistant-navigation-backdrop"
    overlayChildren={<div ref={motion.setVeil} className="assistant-navigation-veil" data-side={motion.side} aria-hidden="true"><i /><i /><i /><i /><i /><i /></div>}>
    {children}
  </Modal>;
}
