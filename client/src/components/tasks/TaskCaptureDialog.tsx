import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';
import { QuickCapture, type QuickCaptureHandle } from './QuickCapture.js';
import type { CaptureDraftScope } from '@/lib/todo.js';

type CaptureInput = { title: string; topicId: string | null; parentId: string | null };

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  draftScope: CaptureDraftScope;
  topicId: string | null;
  onCreate: (input: CaptureInput) => Promise<unknown>;
};

/**
 * "New task" opened from a page header. It reuses QuickCapture, so the draft key, IME guard,
 * submit lock and create mutation are the same as the inline capture. It closes only after the
 * task is saved; on failure the typed title stays and the error is shown in the dialog.
 */
export function TaskCaptureDialog({ open, onOpenChange, title, description, draftScope, topicId, onCreate }: Props) {
  const { t } = useTranslation('tasks');
  const capture = useRef<QuickCaptureHandle>(null);
  const [error, setError] = useState('');
  // Opened from a page button rather than a DialogTrigger, so Radix has no trigger to refocus.
  // Remember the opener before the dialog moves focus, and return to it on close.
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => { if (open) opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; }, [open]);
  const change = (next: boolean) => { if (!next) setError(''); onOpenChange(next); };
  const create = async (input: CaptureInput) => {
    setError('');
    try {
      const result = await onCreate(input);
      change(false);
      return result;
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : t('captureDialog.failed'));
      throw cause;
    }
  };
  return <Dialog open={open} onOpenChange={change}>
    <DialogContent surface="glass" className="max-w-md" onOpenAutoFocus={(event) => { event.preventDefault(); capture.current?.focus(); }} onCloseAutoFocus={(event) => { if (opener.current?.isConnected) { event.preventDefault(); opener.current.focus(); } }}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description && <DialogDescription>{description}</DialogDescription>}
      </DialogHeader>
      <QuickCapture ref={capture} draftScope={draftScope} topicId={topicId} refocusAfterSave={false} onCreate={create} />
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </DialogContent>
  </Dialog>;
}
