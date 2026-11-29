import type { ComponentProps, ReactNode } from 'react';
import { ArrowLeft, X } from 'lucide-react';

import { Button } from '@/components/ui/button.js';
import { cn } from '@/lib/utils.js';

/** Unified leading actions: back, close, expand and shrink share geometry (ghost round button, 36px,
 * size-4 icon, muted foreground that brightens on hover) and differ only in glyph — × leaves,
 * ← goes back, ⤢/⤡ change the layout. */
const navButtonClass = 'shrink-0 rounded-full text-foreground/70 hover:text-foreground';

type NavIconButtonProps = Omit<ComponentProps<typeof Button>, 'children' | 'aria-label'> & {
  /** Localized accessible name, also used as the tooltip. */
  label: string;
  icon: ReactNode;
};

/** Icon-only navigation or layout action. */
export function NavIconButton({ label, icon, className, title, ...props }: NavIconButtonProps) {
  return <Button type="button" variant="ghost" size="icon" aria-label={label} title={title ?? label} className={cn(navButtonClass, className)} {...props}>{icon}</Button>;
}

/** Icon-only close for dialog and panel headers; the label is the localized aria-label. */
export function CloseIconButton({ label, ...props }: Omit<NavIconButtonProps, 'icon'>) {
  return <NavIconButton label={label} icon={<X />} {...props} />;
}

/** Back affordance with an optional label; without one it matches the close button geometry. */
export function BackButton({ label, className, children, ...props }: Omit<ComponentProps<typeof Button>, 'variant'> & {
  /** Localized visible text; omit for the icon-only variant (keep an aria-label via children or aria-label). */
  label?: string;
}) {
  return <Button type="button" variant="ghost" className={cn('h-9 min-w-0 gap-1.5 rounded-full px-2.5 text-sm font-medium text-foreground/70 hover:text-foreground', className)} {...props}>
    <ArrowLeft className="size-4 shrink-0" />
    {label && <span className="truncate">{label}</span>}
    {children}
  </Button>;
}
