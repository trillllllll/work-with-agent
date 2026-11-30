import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';
import { getDocumentRegistry } from '@/lib/documents/runtime.js';
import { isPristineDraft } from '@/lib/documents/session.js';
import type { DocumentDraft } from '@/lib/documents/types.js';
import { documentTabs } from './open.js';

/** Drafts on this device that still hold unsynced work, newest first. */
async function recoverableDrafts(scopeKey: string) {
  return (await getDocumentRegistry(scopeKey).listDrafts()).filter((draft) => !isPristineDraft(draft) && (!draft.resourceId || draft.editSeq !== draft.confirmedSeq || draft.pending || draft.blocked || draft.conflict || draft.organizationPending || draft.title !== draft.confirmedTitle)).sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Number of recoverable local drafts, for entry points that show a count (for example "Local drafts (2)").
 * It is re-read whenever `refreshKey` changes, such as each time the menu holding the entry opens; failures read as 0.
 */
export function useLocalDraftCount(scopeKey: string, refreshKey: unknown) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!scopeKey) { setCount(0); return; }
    let alive = true;
    void recoverableDrafts(scopeKey).then((drafts) => { if (alive) setCount(drafts.length); }).catch(() => { if (alive) setCount(0); });
    return () => { alive = false; };
  }, [scopeKey, refreshKey]);
  return count;
}

/**
 * Local draft recovery. Without `open` it renders its own trigger button; with `open`/`onOpenChange`
 * the caller owns the entry point (for example a "More" menu item) and only the dialog is rendered.
 */
export function LocalDocumentDrafts({ scopeKey, open: controlledOpen, onOpenChange }: { scopeKey: string; open?: boolean; onOpenChange?: (open: boolean) => void }) {
  const { t } = useTranslation('library');
  const controlled = controlledOpen !== undefined;
  const [ownOpen, setOwnOpen] = useState(false);
  const open = controlled ? controlledOpen : ownOpen;
  const setOpen = (next: boolean) => { if (!controlled) setOwnOpen(next); onOpenChange?.(next); };
  const [drafts, setDrafts] = useState<DocumentDraft[]>([]);
  const [error, setError] = useState('');
  const load = async () => {
    setError('');
    try { setDrafts(await recoverableDrafts(scopeKey)); }
    catch (failure) { setError(failure instanceof Error ? failure.message : t('shared.actionFailed')); }
  };
  useEffect(() => {
    if (controlled && controlledOpen && scopeKey) void load();
    // load reads the registry for the current scope each time the dialog opens.
  }, [controlled, controlledOpen, scopeKey]);
  const show = () => { setOpen(true); void load(); };
  return <>{!controlled && <Button size="sm" variant="ghost" disabled={!scopeKey} onClick={show}>{t('document.localDrafts')}</Button>}<Dialog open={open} onOpenChange={setOpen}><DialogContent><DialogHeader><DialogTitle>{t('document.localDrafts')}</DialogTitle><DialogDescription>{t('document.draftsDescription')}</DialogDescription></DialogHeader>{error && <p role="alert">{error}</p>}<div className="max-h-[60vh] overflow-auto space-y-3">{!drafts.length && !error && <p className="library-meta">{t('document.noDrafts')}</p>}{drafts.map((draft) => <div key={`${draft.localId}:${draft.sessionId}`} className="flex items-center justify-between gap-3"><div className="min-w-0"><p className="truncate">{draft.title}</p><p className="text-xs text-muted-foreground">{new Date(draft.updatedAt).toLocaleString()}</p></div><Button size="sm" variant="outline" onClick={() => { void getDocumentRegistry(scopeKey).restoreLocalDraft(draft.localId, draft.sessionId).then((session) => { documentTabs.open(scopeKey, { resourceId: session.getSnapshot().localId, title: session.getSnapshot().title }); setOpen(false); }).catch((failure) => toast.error(failure instanceof Error ? failure.message : t('shared.actionFailed'))); }}>{t('document.recover')}</Button></div>)}</div></DialogContent></Dialog></>;
}
