import { ActionMenu, ActionMenuItem } from '@/components/ui/action-menu.js';
import { Modal } from '@/components/ui/modal.js';
import { TableRow } from '@/components/ui/table-row.js';
import { Surface } from '@/components/ui/surface.js';
import { NativeSelect } from '@/components/ui/native-select.js';
import { Checkbox, Radio } from '@/components/ui/checkbox.js';
import './library.css';
import { askAssistant, usePageContext } from '@/lib/assistant-context.js';
import { DropdownMenuLabel, DropdownMenuSeparator } from '@/components/ui/dropdown-menu.js';
import { FilterMenu, useFilterPanel } from '@/components/ui/filter-menu.js';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover.js';
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlignLeft, ChevronLeft, ChevronRight, Ellipsis, FileCode2, FileText, FolderTree, Link2, MessagesSquare, Paperclip, Plus, X } from 'lucide-react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, ApiError, type Topic } from '@/lib/api.js';
import { intlLocale, t as translate } from '../../i18n/index.js';
import { submitCommands, type Command } from '@/lib/platform.js';
import { BodyText } from '@/components/shared/BodyText.js';
import { Button } from '@/components/ui/button.js';
import { CloseIconButton } from '@/components/ui/nav-buttons.js';
import { ConfirmDialog } from '@/components/dialogs/ConfirmDialog.js';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';
import { Input } from '@/components/ui/input.js';
import { Textarea } from '@/components/ui/textarea.js';
import { Highlighted } from './highlight.js';
import { DocumentWorkspace } from '@/components/documents/DocumentWorkspace.js';
import { LocalDocumentDrafts, useLocalDraftCount } from '@/components/documents/LocalDocumentDrafts.js';
import { documentTabs, openDocument, openNewDocument, useOpenDocuments } from '@/components/documents/open.js';
import { useEditorRuntime } from '@/lib/task-editor-runtime.js';
import { associateMarkdownImports } from '@/lib/documents/markdown-import.js';
import { leaveDocumentViews } from '@/components/documents/leave.js';
import { TaskLinkPicker } from './TaskLinkPicker.js';
import { clearLibraryFilters, libraryFilters, libraryPageSize, librarySearchParams, patchLibrary, useLibrarySnapshot } from './store.js';
import { extractionLabel, formatUpdated, kindLabel, materialKinds, normalizeRow, type MaterialKind, type AnswerResult, type LibraryFolder, type LibraryPreviewTarget, type LibraryRow, type LibraryTag, type MaterialDetail, type Page } from './types.js';
import { enqueueUploads, filesFromList, filesFromTransfer, onLibraryChanged } from './upload.js';
import { activeFilterCount, pageCount, pageSelection, toggleId, togglePage } from './selection.js';
import { knowledgeHash } from '@/hooks/useHashRoute.js';
import { PanelHeader } from '@/components/ui/panel-header.js';

const kindIcon: Record<MaterialKind, ReactNode> = {
  document: <FileText aria-hidden="true" />, text: <AlignLeft aria-hidden="true" />, markdown: <FileCode2 aria-hidden="true" />,
  link: <Link2 aria-hidden="true" />, thread: <MessagesSquare aria-hidden="true" />, attachment: <Paperclip aria-hidden="true" />,
};
const viewKeys = { all: 'libraryPage.viewAll', recent: 'libraryPage.viewRecent', unfiled: 'shared.unfiled', archived: 'libraryPage.viewArchived' } as const;
// Extraction states worth showing on a row; "ready" (body is searchable) is the quiet default.
const noticeableExtraction = new Set(['queued', 'running', 'partial', 'blocked', 'failed', 'unsupported']);

type Editor =
  | { kind: 'folder-create'; parentId: string | null }
  | { kind: 'tag-create' }
  | { kind: 'folder-rename'; folder: LibraryFolder }
  | { kind: 'folder-move'; folder: LibraryFolder }
  | { kind: 'tag-rename'; tag: LibraryTag }
  | { kind: 'material-rename'; id: string; title: string };

type LibraryDeleteTarget = { kind: 'folder'; folder: LibraryFolder } | { kind: 'tag'; tag: LibraryTag };
type LibraryConfirm = { kind: 'archive'; count: number } | LibraryDeleteTarget;

export function LibraryPage({ topics, selectedTopicId = '', onOpenTask }: { topics: Topic[]; selectedTopicId?: string; onOpenTask: (taskId: string) => void | Promise<void> }) {
  const { t } = useTranslation('library');
  const snapshot = useLibrarySnapshot();
  const runtime = useEditorRuntime();
  const documentScope = runtime?.scopeKey ?? '';
  const documents = useOpenDocuments(documentScope);
  const documentOpen = Boolean(documents.active || documents.create);
  const client = useQueryClient();
  const surfaceRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const restored = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const directoryRef = useRef<HTMLInputElement>(null);
  const bundleRef = useRef<HTMLInputElement>(null);
  const [importingBundle, setImportingBundle] = useState(false);
  const [composing, setComposing] = useState(false);
  const [debounced, setDebounced] = useState(snapshot.query);
  const [narrow, setNarrow] = useState(false);
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [dialog, setDialog] = useState<'move' | 'tags' | 'tasks' | 'ask' | null>(null);
  const [composer, setComposer] = useState<'link' | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [rowMenu, setRowMenu] = useState<string | null>(null);
  const [pageNotice, setPageNotice] = useState('');
  const [confirm, setConfirm] = useState<LibraryConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  // Batch actions stay hidden until the user turns on multi-select. A kept selection (for example after a partial batch) keeps the mode on.
  const [selectingMode, setSelectingMode] = useState(() => snapshot.selectedIds.length > 0);
  const selecting = selectingMode || snapshot.selectedIds.length > 0;
  const filterCount = activeFilterCount(snapshot);
  const filterPanel = useFilterPanel();
  const [bulkMoreOpen, setBulkMoreOpen] = useState(false);
  const [draftsOpen, setDraftsOpen] = useState(false);
  // The row the user just came back from keeps a quiet "just viewed" marker.
  const [lastViewed, setLastViewed] = useState('');
  const openedRow = useRef('');
  // Re-read whenever the "More" menu opens so the entry shows the current draft count.
  const draftCount = useLocalDraftCount(documentScope, moreOpen);
  const startSelecting = (id?: string) => { setSelectingMode(true); if (id) patchLibrary({ selectedIds: toggleId(snapshot.selectedIds, id, true) }); };
  const stopSelecting = () => { setSelectingMode(false); setBulkMoreOpen(false); patchLibrary({ selectedIds: [] }); };
  const toggleRow = (id: string) => patchLibrary({ selectedIds: toggleId(snapshot.selectedIds, id, !snapshot.selectedIds.includes(id)) });
  const params = librarySearchParams(snapshot);
  const searching = debounced.trim().length > 0;
  usePageContext('library-list', { pageState: { query: debounced, folderId: snapshot.folderId, tagIds: snapshot.tagIds, kind: snapshot.kind, libraryView: snapshot.view, taskTopicId: snapshot.taskTopicId, linkedTaskId: snapshot.taskId } });
  const list = useQuery({
    queryKey: ['library', 'list', searching ? debounced : '', params.toString()],
    queryFn: ({ signal }) => searching
      ? api<Page<LibraryRow>>(`/api/v1/library/search?q=${encodeURIComponent(debounced.trim())}&${params}`, { signal })
      : api<Page<LibraryRow>>(`/api/v1/library/materials?${params}`, { signal }),
    placeholderData: keepPreviousData,
    refetchInterval: 3000,
    retry: false,
  });
  const folders = useQuery({ queryKey: ['library', 'folders'], queryFn: ({ signal }) => api<{ items: LibraryFolder[] }>('/api/v1/library/folders', { signal }) });
  const tags = useQuery({ queryKey: ['library', 'tags'], queryFn: ({ signal }) => api<{ items: LibraryTag[] }>('/api/v1/library/tags', { signal }) });
  const rows = (list.data?.items ?? []).map((item) => normalizeRow(item));
  const refresh = async () => { await client.invalidateQueries({ queryKey: ['library'] }); };
  useEffect(() => {
    const stop = onLibraryChanged(() => { void refresh(); });
    return () => { stop(); };
  }, [client]);
  useEffect(() => {
    if (composing) return;
    const timer = window.setTimeout(() => setDebounced(snapshot.query), 200);
    return () => window.clearTimeout(timer);
  }, [snapshot.query, composing]);
  useEffect(() => {
    if (restored.current || !listRef.current) return;
    restored.current = true;
    listRef.current.scrollTop = snapshot.scrollTop;
  }, [snapshot.scrollTop, rows.length]);
  useLayoutEffect(() => {
    const node = surfaceRef.current;
    if (!node) return;
    const measure = () => setNarrow(node.getBoundingClientRect().width < 760);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const target = { topicId: null, folderId: snapshot.folderId || null, taskIds: [] as string[] };
  const takeFiles = async (files: Array<{ file: File; relativePath: string }>) => {
    if (!files.length) return;
    const records = await enqueueUploads(files, target);
    if (documentScope && files.some(({ file }) => /\.md(?:own|arkdown)?$/i.test(file.name))) {
      try {
        const result = await associateMarkdownImports(records, documentScope);
        if (result.missing) toast.message(t('document.missingAssets', { count: result.missing }));
      } catch (error) { toast.error(error instanceof Error ? error.message : t('shared.actionFailed')); }
    }
    await refresh();
  };
  const importBundle = async (file: File) => {
    if (!documentScope || importingBundle) return;
    setImportingBundle(true);
    try { const { importResourceBundle } = await import('@/lib/documents/bundle.js'); const imported = await importResourceBundle(file, documentScope, { folderId: snapshot.folderId || null }); await refresh(); openDocument({ resourceId: imported.resourceId }); }
    catch (error) { toast.error(error instanceof Error ? error.message : t('shared.actionFailed')); }
    finally { setImportingBundle(false); }
  };
  const onDrop = async (event: DragEvent) => {
    if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('[data-testid="document-workspace"]'))) return;
    event.preventDefault();
    setDragging(false);
    await takeFiles(await filesFromTransfer(event.dataTransfer));
  };
  const closePreview = async () => {
    const visible = documents.tabs.filter((tab) => tab.key === documents.active || tab.key === documents.secondary);
    try {
      if (!await leaveDocumentViews(documentScope, visible, visible)) { toast.error(t('document.storageFailed')); return; }
    } catch (error) { toast.error(error instanceof Error ? error.message : t('document.storageFailed')); return; }
    documentTabs.showList(documentScope);
    patchLibrary({ preview: null });
  };
  // Every way back to the list (Escape, the workspace back button, closing the last tab) lands on the row
  // that was opened: the list scroll comes back, the row takes focus and carries the "just viewed" marker.
  useEffect(() => {
    if (documentOpen) {
      if (snapshot.preview?.materialId) openedRow.current = snapshot.preview.materialId;
      return;
    }
    const id = openedRow.current;
    openedRow.current = '';
    if (!id) return;
    // Back in the list means the preview target is done; a reload must not reopen it.
    if (snapshot.preview) patchLibrary({ preview: null });
    setLastViewed(id);
    const scrollTop = snapshot.scrollTop;
    requestAnimationFrame(() => {
      if (listRef.current) listRef.current.scrollTop = scrollTop;
      document.querySelector<HTMLElement>(`[data-testid="library-row-${CSS.escape(id)}"]`)?.focus();
    });
  }, [documentOpen, snapshot.preview?.materialId]);
  // The folder sheet belongs to the list; it never stays open over a document.
  useEffect(() => { if (documentOpen) setFoldersOpen(false); }, [documentOpen]);
  const applyBatch = async (ids: string[], build: (item: MaterialDetail) => Command): Promise<{ ok: boolean; text: string; changeIds: string[] }> => {
    const locked = ids.slice();
    if (!locked.length) return { ok: false, text: t('libraryPage.batchResult', { done: 0, remaining: 0 }), changeIds: [] };
    let done = 0;
    const changeIds: string[] = [];
    try {
      const latest = await Promise.all(locked.map((itemId) => api<MaterialDetail>(`/api/v1/library/materials/${itemId}`)));
      const commands = latest.map(build);
      for (let index = 0; index < commands.length; index += 50) {
        const slice = commands.slice(index, index + 50);
        try {
          const result = await submitCommands(slice);
          if (result.status !== 'applied') throw new Error('incomplete');
          if (result.changeId) changeIds.push(result.changeId);
          done += slice.length;
        } catch {
          patchLibrary({ selectedIds: locked.slice(done) });
          return { ok: false, text: t('libraryPage.batchResult', { done, remaining: locked.length - done }), changeIds };
        }
      }
    } catch {
      patchLibrary({ selectedIds: locked.slice(done) });
      return { ok: false, text: t('libraryPage.batchResult', { done, remaining: locked.length - done }), changeIds };
    }
    // A fully applied batch ends multi-select; a partial one returned above and keeps the unfinished items selected.
    setSelectingMode(false);
    setBulkMoreOpen(false);
    patchLibrary({ selectedIds: [] });
    await refresh();
    return { ok: true, text: '', changeIds };
  };
  const undoChanges = async (changeIds: string[]) => {
    try {
      for (const changeId of changeIds) await api(`/api/changes/${changeId}/undo`, { method: 'POST', body: '{}', headers: { 'X-Request-ID': crypto.randomUUID() } });
      await refresh();
      toast.success(translate('app:action.undone'));
    } catch (error) { toast.error(error instanceof Error ? error.message : t('shared.actionFailed')); }
  };
  const runConfirmed = async () => {
    if (!confirm || confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (confirm.kind === 'archive') {
        const outcome = await applyBatch(snapshot.selectedIds, (item) => ({ kind: 'material.archive', targetId: item.id, expectedRevision: item.revision, input: { archived: true } }));
        if (outcome.ok && outcome.changeIds.length) {
          toast.success(t('libraryPage.archivedToast', { count: confirm.count }), { duration: 8000, action: { label: translate('app:action.undo'), onClick: () => { void undoChanges(outcome.changeIds); } } });
        } else if (!outcome.ok) setPageNotice(outcome.text);
        setConfirm(null);
      } else {
        if (confirm.kind === 'folder') await submitCommands([{ kind: 'libraryFolder.delete', targetId: confirm.folder.id, expectedRevision: confirm.folder.revision, input: {} }]);
        else await submitCommands([{ kind: 'libraryTag.delete', targetId: confirm.tag.id, expectedRevision: confirm.tag.revision, input: {} }]);
        await refresh();
        setConfirm(null);
      }
    } catch (error) { toast.error(error instanceof Error ? error.message : t('shared.actionFailed')); } finally { setConfirmBusy(false); }
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // Escape cancels an IME candidate list; it is never a page command during composition.
      if (event.isComposing || event.keyCode === 229) return;
      const node = event.target;
      if (node instanceof Element && node.closest('[role="dialog"]')) return;
      if (rowMenu) { setRowMenu(null); return; }
      if (addOpen) { setAddOpen(false); return; }
      if (moreOpen) { setMoreOpen(false); return; }
      if (foldersOpen) { setFoldersOpen(false); return; }
      if (dialog || composer || editor) return;
      if (!documentOpen) {
        // Escape leaves multi-select, except while typing in a field.
        if (selecting && !(node instanceof Element && node.closest('input, textarea, select, [contenteditable="true"]'))) { event.preventDefault(); stopSelecting(); }
        return;
      }
      // Escape inside an editing surface or an open popup belongs to that control and must not close the document.
      if (node instanceof Element && node.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]')) return;
      event.preventDefault();
      void closePreview();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  const openPreview = (row: LibraryRow) => {
    const hit = row.hits[0];
    const preview: LibraryPreviewTarget = hit?.chunkId
      ? { materialId: row.id, revision: typeof hit.revision === 'number' ? hit.revision : null, chunkId: hit.chunkId }
      : { materialId: row.id, revision: null, chunkId: null };
    patchLibrary({ preview });
    openDocument({ resourceId: preview.materialId, revision: preview.revision, chunkId: preview.chunkId, title: row.title });
  };
  useEffect(() => {
    if (!documentScope || !snapshot.preview) return;
    const params = new URLSearchParams(window.location.hash.split('?')[1] ?? '');
    if (params.has('resource') || params.has('create')) return;
    documentTabs.open(documentScope, { resourceId: snapshot.preview.materialId, revision: snapshot.preview.revision, chunkId: snapshot.preview.chunkId });
  }, [documentScope, snapshot.preview?.materialId, snapshot.preview?.revision, snapshot.preview?.chunkId]);
  const saveEditor = async (value: string) => {
    if (!editor) return;
    if (!value && editor.kind !== 'folder-move') return;
    try {
      if (editor.kind === 'folder-create') await submitCommands([{ kind: 'libraryFolder.create', input: { parentId: editor.parentId, name: value } }], crypto.randomUUID());
      if (editor.kind === 'tag-create') await submitCommands([{ kind: 'libraryTag.create', input: { name: value } }], crypto.randomUUID());
      if (editor.kind === 'folder-rename') await submitCommands([{ kind: 'libraryFolder.update', targetId: editor.folder.id, expectedRevision: editor.folder.revision, input: { name: value } }]);
      if (editor.kind === 'tag-rename') await submitCommands([{ kind: 'libraryTag.update', targetId: editor.tag.id, expectedRevision: editor.tag.revision, input: { name: value } }]);
      if (editor.kind === 'material-rename') {
        const detail = await api<MaterialDetail>(`/api/v1/library/materials/${editor.id}`);
        await submitCommands([{ kind: 'material.update', targetId: editor.id, expectedRevision: detail.revision, input: { title: value } }]);
      }
      if (editor.kind === 'folder-move') await submitCommands([{ kind: 'libraryFolder.update', targetId: editor.folder.id, expectedRevision: editor.folder.revision, input: { parentId: value || null } }]);
      setEditor(null);
      await refresh();
    } catch (error) { toast.error(error instanceof ApiError ? error.message : t('shared.actionFailed')); }
  };

  const pageNumber = Math.floor(snapshot.cursor / libraryPageSize) + 1;
  const pages = pageCount(list.data?.total ?? 0, libraryPageSize);
  const pageIds = rows.map((row) => row.id);
  const pageState = pageSelection(snapshot.selectedIds, pageIds);
  const folderItems = folders.data?.items ?? [];
  const tagItems = tags.data?.items ?? [];
  const scopeLabel = snapshot.folderId
    ? folderItems.find(folder => folder.id === snapshot.folderId)?.name ?? t('libraryPage.currentFolder')
    : t(viewKeys[snapshot.view]);
  const topicLabel = snapshot.taskTopicId === 'inbox' ? t('shared.inbox') : topics.find((topic) => topic.id === snapshot.taskTopicId)?.name ?? snapshot.taskTopicId;
  // Active filters stay visible as removable chips above the list; on phones the folder scope is one of them.
  const chips: Array<{ key: string; label: string; clear: () => void }> = [
    ...(narrow && (snapshot.folderId || snapshot.view !== 'all') ? [{ key: 'scope', label: scopeLabel, clear: () => patchLibrary({ view: 'all', folderId: '' }) }] : []),
    ...(snapshot.kind ? [{ key: 'kind', label: kindLabel(snapshot.kind), clear: () => patchLibrary({ kind: '' }) }] : []),
    ...(snapshot.taskTopicId ? [{ key: 'topic', label: topicLabel, clear: () => patchLibrary({ taskTopicId: '' }) }] : []),
    ...snapshot.tagIds.map((id) => ({ key: `tag:${id}`, label: `#${tagItems.find((tag) => tag.id === id)?.name ?? id}`, clear: () => patchLibrary({ tagIds: snapshot.tagIds.filter((item) => item !== id) }) })),
  ];
  const clearChips = () => patchLibrary({ kind: '', taskTopicId: '', tagIds: [], ...(narrow ? { view: 'all' as const, folderId: '' } : {}) });
  const newDocument = () => openNewDocument('richdoc-v1', { folderId: snapshot.folderId || null });
  const selectedCount = snapshot.selectedIds.length;
  const showSelectionBar = selecting && !documentOpen;
  const showChecks = !narrow || selecting;
  const filterLabel = filterCount ? t('libraryPage.filterActive', { n: filterCount }) : t('libraryPage.filter');
  // Same contract as Today's "···": a dot plus a summarised name while filtered.
  const moreLabel = filterCount ? t('libraryPage.moreFiltered', { n: filterCount }) : t('shared.more');
  const limitedScope = Boolean(snapshot.folderId || snapshot.view !== 'all' || snapshot.taskId);
  const emptyMessage = () => {
    if (list.data?.total) return t('libraryPage.emptyPage');
    if (searching || filterCount) return t('shared.noMatchingMaterials');
    if (snapshot.taskId) return t('libraryPage.emptyTaskScope');
    return limitedScope ? t('libraryPage.emptyScope', { scope: scopeLabel }) : t('libraryPage.emptyLibrary');
  };
  // Creating comes before importing; every entry of the former "Add" menu is still here.
  const addItems = <>
    <ActionMenuItem onSelect={() => { setAddOpen(false); openNewDocument('markdown', { folderId: snapshot.folderId || null }); }}>{t('document.newMarkdown')}</ActionMenuItem>
    <ActionMenuItem onSelect={() => { setAddOpen(false); openNewDocument('text', { folderId: snapshot.folderId || null }); }}>{t('document.newText')}</ActionMenuItem>
    <ActionMenuItem onSelect={() => { setAddOpen(false); setComposer('link'); }}>{t('kind.link')}</ActionMenuItem>
    <DropdownMenuSeparator />
    <DropdownMenuLabel>{t('libraryPage.importGroup')}</DropdownMenuLabel>
    <ActionMenuItem onSelect={() => { setAddOpen(false); fileRef.current?.click(); }}>{t('libraryPage.importFileMenu')}</ActionMenuItem>
    <ActionMenuItem onSelect={() => { setAddOpen(false); directoryRef.current?.click(); }}>{t('libraryPage.importFolderMenu')}</ActionMenuItem>
    <ActionMenuItem disabled={importingBundle || !documentScope} onSelect={() => { setAddOpen(false); bundleRef.current?.click(); }}>{t('libraryPage.importBundleMenu')}</ActionMenuItem>
  </>;
  const cancelled = list.error instanceof DOMException && list.error.name === 'AbortError';
  const showError = list.isError && !cancelled;
  return <section ref={surfaceRef} className="library-surface library-page" data-testid="library-surface" data-narrow={narrow ? 'true' : 'false'} data-document-open={documentOpen ? 'true' : 'false'} onDragOver={(event) => { if ([...event.dataTransfer.items].some((item) => item.kind === 'file')) { event.preventDefault(); setDragging(true); } }} onDragLeave={() => setDragging(false)} onDrop={(event) => { void onDrop(event); }} onPaste={(event) => {
    const node = event.target;
    if (node instanceof HTMLElement && node.closest('input, textarea, [contenteditable="true"]')) return;
    const files = [...event.clipboardData.files];
    if (!files.length) return;
    event.preventDefault();
    void takeFiles(files.map((file) => ({ file, relativePath: file.name })));
  }}>
    <div className={`library-frame ${dragging ? 'library-drop' : ''}`}>
      {/* The drafts dialog and the hidden file inputs stay mounted while a document covers the list chrome. */}
      <LocalDocumentDrafts scopeKey={documentScope} open={draftsOpen} onOpenChange={setDraftsOpen} />
      <Input variant="inline" ref={bundleRef} className="sr-only" type="file" accept=".zip" aria-label={t('document.bundleImport')} onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void importBundle(file); }} />
      <Input variant="inline" ref={fileRef} className="sr-only" type="file" multiple aria-label={t('libraryPage.chooseFiles')} onChange={(event) => { const files = [...(event.target.files ?? [])]; event.target.value = ''; if (files.length) void filesFromList(files).then(takeFiles); }} />
      <Input variant="inline" ref={(node) => { directoryRef.current = node; node?.setAttribute('webkitdirectory', ''); }} className="sr-only" type="file" multiple aria-label={t('libraryPage.chooseFolder')} onChange={(event) => { const files = [...(event.target.files ?? [])]; event.target.value = ''; if (files.length) void filesFromList(files).then(takeFiles); }} />
      {/* With a document open only its own workspace (with its back button) shows; the list title, find row and folders step aside. */}
      {!documentOpen && <>
      <header className="library-titlebar">
        <div className="library-title-group">
          <h1 className="library-title">{t('shared.library')}</h1>
          {documents.tabs.length > 0 && !documentOpen && <Button size="xs" variant="ghost" onClick={() => documentTabs.activate(documentScope, documents.tabs[documents.tabs.length - 1].key)}>{t('libraryPage.openedCount', { count: documents.tabs.length })}</Button>}
        </div>
        <div className="library-title-links">
          {narrow
            ? <ActionMenu open={addOpen} onOpenChange={setAddOpen} trigger={<Button variant="default" size="bare" type="button" className="library-btn library-btn-primary library-more" aria-label={t('libraryPage.createOrImport')}><Plus aria-hidden="true" className="size-5" /></Button>}>
                <ActionMenuItem onSelect={() => { setAddOpen(false); newDocument(); }}>{t('document.new')}</ActionMenuItem>
                {addItems}
              </ActionMenu>
            : <>
                <Button variant="default" size="bare" type="button" className="library-btn library-btn-primary" onClick={newDocument}><Plus aria-hidden="true" className="size-4" />{t('document.new')}</Button>
                <ActionMenu open={addOpen} onOpenChange={setAddOpen} trigger={<Button variant="outline" size="bare" type="button" className="library-btn">{t('libraryPage.add')}</Button>}>{addItems}</ActionMenu>
              </>}
          {/* Filters open from the page "···" menu, as on Today; the existing filter popover anchors to that button and gives focus back to it. */}
          <Popover open={filterPanel.open} onOpenChange={filterPanel.setOpen}>
            <PopoverAnchor asChild><span className="inline-flex">
              <FilterMenu open={moreOpen} onOpenChange={setMoreOpen} label={t('shared.more')} activeLabel={moreLabel}
                count={filterCount} triggerClassName="library-btn library-more" triggerRef={filterPanel.triggerRef} onCloseAutoFocus={filterPanel.onMenuCloseFocus}>
                <ActionMenuItem disabled={selecting || documentOpen} onSelect={filterPanel.requestOpen}>{filterLabel}</ActionMenuItem>
                <ActionMenuItem disabled={!filterCount} onSelect={() => { setMoreOpen(false); clearLibraryFilters(); }}>{t('libraryPage.clearFilters')}</ActionMenuItem>
                <DropdownMenuSeparator />
                <ActionMenuItem disabled={selecting || documentOpen} onSelect={() => { setMoreOpen(false); startSelecting(); }}>{t('libraryPage.selectMultiple')}</ActionMenuItem>
                <ActionMenuItem disabled={!documentScope} onSelect={() => { setMoreOpen(false); setDraftsOpen(true); }}>{draftCount ? t('libraryPage.localDraftsCount', { n: draftCount }) : t('document.localDrafts')}</ActionMenuItem>
                <ActionMenuItem onSelect={() => { setMoreOpen(false); setDialog('ask'); }}>{t('libraryPage.askMaterials')}</ActionMenuItem>
                <DropdownMenuSeparator />
                <ActionMenuItem onSelect={() => { setMoreOpen(false); window.location.hash = knowledgeHash('memories', selectedTopicId); }}>{t('libraryPage.memory')}</ActionMenuItem>
                <ActionMenuItem onSelect={() => { setMoreOpen(false); window.location.hash = knowledgeHash('brief', selectedTopicId); }}>{t('libraryPage.currentProgress')}</ActionMenuItem>
              </FilterMenu>
            </span></PopoverAnchor>
            <PopoverContent aria-label={t('libraryPage.filter')} align="end" className="library-surface library-filter-pop" onCloseAutoFocus={filterPanel.onPanelCloseFocus}>
              <div className="library-filter-section">
                <p className="library-meta">{t('libraryPage.columnType')}</p>
                <div className="library-chip-row">
                  <Button variant="chip" size="bare" type="button" className="library-filter-chip" aria-pressed={!snapshot.kind} onClick={() => patchLibrary({ kind: '' })}>{t('libraryPage.filterAll')}</Button>
                  {materialKinds.map((value) => <Button key={value} variant="chip" size="bare" type="button" className="library-filter-chip" aria-pressed={snapshot.kind === value} onClick={() => patchLibrary({ kind: snapshot.kind === value ? '' : value })}>{kindLabel(value)}</Button>)}
                </div>
              </div>
              <div className="library-filter-section">
                <p className="library-meta">{t('libraryPage.filterLists')}</p>
                <NativeSelect className="library-select w-full" aria-label={t('libraryPage.linkedTaskFilter')} value={snapshot.taskTopicId} onChange={(event) => patchLibrary({ taskTopicId: event.target.value })}>
                  <option value="">{t('libraryPage.allLists')}</option>
                  <option value="inbox">{t('shared.inbox')}</option>
                  {topics.map((topic) => <option key={topic.id} value={topic.id}>{topic.name}</option>)}
                </NativeSelect>
              </div>
              {tagItems.length > 0 && <div className="library-filter-section">
                <p className="library-meta">{t('shared.tags')}</p>
                <div className="library-chip-row">
                  {tagItems.map((tag) => <Button key={tag.id} variant="chip" size="bare" type="button" className="library-filter-chip" aria-pressed={snapshot.tagIds.includes(tag.id)} onClick={() => patchLibrary({ tagIds: snapshot.tagIds.includes(tag.id) ? snapshot.tagIds.filter((item) => item !== tag.id) : [...snapshot.tagIds, tag.id] })}>#{tag.name}</Button>)}
                </div>
              </div>}
              <div className="library-filter-foot">
                <Button variant="ghost" size="bare" type="button" className="library-btn" disabled={!filterCount} onClick={clearLibraryFilters}>{t('libraryPage.clearFilters')}</Button>
                <Button variant="default" size="bare" type="button" className="library-btn library-btn-primary" onClick={() => filterPanel.setOpen(false)}>{t('libraryPage.filterDone')}</Button>
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </header>
      {showSelectionBar
        // While selecting, the batch bar takes the place of the search row instead of stacking under it.
        ? <div className="library-toolbar library-selectbar" role="group" aria-label={t('libraryPage.bulkActions')}>
            <CloseIconButton className="library-selectbar-close" label={t('libraryPage.clearSelection')} onClick={stopSelecting} />
            <span className="library-name library-selectbar-count" aria-live="polite">{selectedCount ? t('libraryPage.selectedCount', { count: selectedCount }) : t('libraryPage.selectMaterials')}</span>
            <Button variant="outline" size="bare" type="button" className="library-btn" disabled={!selectedCount} onClick={() => setDialog('move')}>{t('shared.move')}</Button>
            <Button variant="outline" size="bare" type="button" className="library-btn" disabled={!selectedCount} onClick={() => setDialog('tags')}>{t('shared.tags')}</Button>
            <ActionMenu open={bulkMoreOpen} onOpenChange={setBulkMoreOpen} trigger={<Button variant="outline" size="bare" type="button" className="library-btn library-more" disabled={!selectedCount} aria-label={t('libraryPage.moreBulkActions')}><Ellipsis aria-hidden="true" className="size-4" /></Button>}>
              <ActionMenuItem onSelect={() => { setBulkMoreOpen(false); setDialog('tasks'); }}>{t('libraryPage.linkTasks')}</ActionMenuItem>
              <DropdownMenuSeparator />
              <ActionMenuItem variant="destructive" onSelect={() => { setBulkMoreOpen(false); setConfirm({ kind: 'archive', count: selectedCount }); }}>{t('libraryPage.archiveMenu')}</ActionMenuItem>
            </ActionMenu>
          </div>
        : <div className="library-toolbar library-findbar" role="search">
            <Input ref={searchRef} type="search" className="library-search" aria-label={t('shared.searchMaterials')} placeholder={t('shared.searchPlaceholder')} value={snapshot.query} onChange={(event) => patchLibrary({ query: event.target.value })} onCompositionStart={() => setComposing(true)} onCompositionEnd={(event) => { setComposing(false); patchLibrary({ query: event.currentTarget.value }); }} />
            {narrow && <Button variant="outline" size="bare" type="button" className="library-btn library-more" aria-label={t('libraryPage.folderScope', { scope: scopeLabel })} onClick={() => setFoldersOpen(true)}><FolderTree aria-hidden="true" className="size-4" /></Button>}
          </div>}
      {pageNotice && <p className="library-meta" role="alert">{pageNotice}</p>}
      </>}
      <div className={`library-body ${documentOpen ? 'has-document' : 'no-preview'}`}>
        {!documentOpen && <FolderNav folders={folderItems} tags={tagItems} open={foldersOpen} onClose={() => setFoldersOpen(false)} onEdit={setEditor} onRequestDelete={setConfirm} />}
        <Surface as="div" tone="sheet" ref={listRef} className="library-panel library-document-list" hidden={documentOpen} data-testid="library-list" onScroll={(event) => patchLibrary({ scrollTop: event.currentTarget.scrollTop })}>
          {!showError && <div className="library-caption" data-testid="library-caption">
            <span className="library-name truncate">{searching ? t('libraryPage.searchResults', { query: debounced.trim() }) : scopeLabel}</span>
            {list.data && <span className="library-meta">{t('libraryPage.countShort', { count: list.data.total })}</span>}
            {chips.map((chip) => <Button key={chip.key} variant="chip" size="bare" type="button" className="library-filter-chip" aria-label={t('libraryPage.removeFilter', { name: chip.label })} onClick={chip.clear}><span className="truncate">{chip.label}</span><X aria-hidden="true" className="size-3.5" /></Button>)}
            {chips.length > 1 && <Button variant="ghost" size="bare" type="button" className="library-btn library-caption-clear" onClick={clearChips}>{t('libraryPage.clearAll')}</Button>}
          </div>}
          {showError && <div className="library-error" role="alert"><p>{list.error instanceof Error ? list.error.message : t('shared.materialsLoadFailed')}</p><Button variant="outline" size="bare" type="button" className="library-btn" onClick={() => { void list.refetch(); }}>{t('shared.retry')}</Button></div>}
          {!showError && list.isLoading && !list.data && <p className="library-meta p-3">{t('shared.loadingMaterials')}</p>}
          {list.isSuccess && !list.isPlaceholderData && !rows.length && <div className="space-y-3 p-6">
            <p role="status">{emptyMessage()}</p>
            {!list.data.total && (filterCount > 0 || searching || limitedScope) && <div className="flex flex-wrap gap-2">
              {filterCount > 0 && <Button variant="outline" size="bare" className="library-btn" onClick={() => {
                clearLibraryFilters();
                filterPanel.triggerRef.current?.focus();
              }}>{t('libraryPage.clearFilters')}</Button>}
              {searching && <Button variant="outline" size="bare" className="library-btn" onClick={() => {
                patchLibrary({ query: '' });
                setDebounced('');
                (searchRef.current ?? filterPanel.triggerRef.current)?.focus();
              }}>{t('libraryPage.clearSearch')}</Button>}
              {limitedScope && !searching && !filterCount && <Button variant="outline" size="bare" className="library-btn" onClick={() => {
                patchLibrary({ view: 'all', folderId: '', taskId: '', scrollTop: 0 });
                filterPanel.triggerRef.current?.focus();
              }}>{t('libraryPage.showAllMaterials')}</Button>}
            </div>}
          </div>}
          {/* Desktop keeps the check column; its boxes appear on hover/focus and checking one starts multi-select. Phones add the column only while selecting. */}
          {!showError && rows.length > 0 && <table className="library-table" data-selecting={selecting ? 'true' : 'false'}>
            <thead><TableRow>
              {showChecks && <th className="library-col-check"><label className="library-check-hit"><Checkbox className="library-check" aria-label={t('libraryPage.selectPage')} checked={pageState === 'all'} ref={(node) => { if (node) node.indeterminate = pageState === 'some'; }} onChange={(event) => patchLibrary({ selectedIds: togglePage(snapshot.selectedIds, pageIds, event.target.checked) })} /></label></th>}
              <th>{t('libraryPage.columnName')}</th><th className="library-col-optional">{t('libraryPage.columnType')}</th><th className="library-col-count">{t('libraryPage.linkedTasksColumn')}</th><th className="library-col-optional">{t('libraryPage.columnUpdated')}</th><th className="library-col-actions"><span className="sr-only">{t('libraryPage.rowActions')}</span></th>
            </TableRow></thead>
            <tbody>
              {rows.map((row) => {
                const hit = row.hits[0];
                const checked = snapshot.selectedIds.includes(row.id);
                // Desktop rows always open (the checkbox is the selection target); on phones a row click toggles while selecting.
                const activate = () => { if (narrow && selecting) toggleRow(row.id); else openPreview(row); };
                return <TableRow key={row.id} data-testid={`library-row-${row.id}`} aria-selected={selecting ? checked : snapshot.preview?.materialId === row.id} data-checked={selecting && checked ? 'true' : undefined} tabIndex={0} onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); activate(); } }} className={`library-row library-color ${hit ? 'has-snippet' : ''}`} onClick={activate}>
                  {showChecks && <td><label className="library-check-hit" onClick={(event) => event.stopPropagation()}><Checkbox className="library-check"  aria-label={t('shared.selectNamed', { name: row.title })} checked={checked} onClick={(event) => event.stopPropagation()} onChange={(event) => patchLibrary({ selectedIds: toggleId(snapshot.selectedIds, row.id, event.target.checked) })} /></label></td>}
                  <td><div className="library-name-line"><span className="library-kind-icon">{kindIcon[row.kind]}</span><span className="library-name truncate">{row.title}</span>{lastViewed === row.id && <span className="library-meta library-just-viewed">{t('libraryPage.justViewed')}</span>}</div><div className="library-meta truncate">{hit ? <Highlighted text={hit.snippet} start={hit.highlightStart} end={hit.highlightEnd} /> : t('libraryPage.rowMeta', { folder: folderName(folderItems, row.folderId), tags: row.tags.map((tag) => `#${tag.name}`).join(' '), status: noticeableExtraction.has(row.extraction.status) ? extractionLabel(row.extraction.status) : '' })}</div></td>
                  <td className="library-col-optional library-meta">{kindLabel(row.kind)}</td>
                  <td className="library-meta">{row.linkedTaskCount}</td>
                  <td className="library-col-optional library-meta">{formatUpdated(row.updatedAt)}</td>
                  <td><ActionMenu open={rowMenu === row.id} onOpenChange={open => setRowMenu(open ? row.id : null)} trigger={<Button variant="ghost" size="bare" type="button" className="library-btn library-more" aria-label={t('shared.moreNamed', { name: row.title })} onClick={event => event.stopPropagation()}><Ellipsis aria-hidden="true" className="size-4" /></Button>}>
                    <ActionMenuItem onSelect={() => { setRowMenu(null); openPreview(row); }}>{t('libraryPage.open')}</ActionMenuItem>
                    <ActionMenuItem onSelect={() => { setRowMenu(null); setEditor({ kind: 'material-rename', id: row.id, title: row.title }); }}>{t('shared.rename')}</ActionMenuItem>
                    {!checked && <ActionMenuItem onSelect={() => { setRowMenu(null); startSelecting(row.id); }}>{t('libraryPage.select')}</ActionMenuItem>}
                  </ActionMenu>
                  </td>
                </TableRow>;
              })}
            </tbody>
          </table>}
          {/* The caption already shows the count, so a single page needs no pager. */}
          {!showError && list.data && (pages > 1 || snapshot.cursor > 0) && <footer className="library-pagination" data-testid="library-pagination">
            <span>{t('libraryPage.materialTotal', { count: list.data.total })}</span>
            <Button variant="outline" size="bare" type="button" className="library-btn" aria-label={t('shared.previousPage')} disabled={snapshot.cursor <= 0 || list.isPlaceholderData} onClick={() => patchLibrary({ cursor: Math.max(0, snapshot.cursor - libraryPageSize) })}><ChevronLeft aria-hidden="true" className="size-4" /><span className="library-pager-text">{t('shared.previousPage')}</span></Button>
            <span>{t('libraryPage.pageOf', { page: pageNumber, pages: Math.max(pages, pageNumber) })}</span>
            <Button variant="outline" size="bare" type="button" className="library-btn" aria-label={t('shared.nextPage')} disabled={list.data.nextCursor == null || list.isPlaceholderData} onClick={() => { if (list.data?.nextCursor != null) patchLibrary({ cursor: list.data.nextCursor }); }}><span className="library-pager-text">{t('shared.nextPage')}</span><ChevronRight aria-hidden="true" className="size-4" /></Button>
          </footer>}
        </Surface>
        <div className="document-workspace-host" hidden={!documentOpen}>{documentScope ? <DocumentWorkspace scopeKey={documentScope} onOpenTask={onOpenTask} /> : <p role="status">{t('document.noRuntime')}</p>}</div>
      </div>
    </div>
    {dialog && <BatchDialog mode={dialog} ids={snapshot.selectedIds} topics={topics} folders={folders.data?.items ?? []} tags={tags.data?.items ?? []} onClose={() => setDialog(null)} applyBatch={applyBatch} />}
    {confirm && <ConfirmDialog
      title={confirm.kind === 'archive' ? t('libraryPage.confirmArchiveTitle') : confirm.kind === 'folder' ? t('libraryPage.confirmFolderDeleteTitle') : t('libraryPage.confirmTagDeleteTitle')}
      itemName={confirm.kind === 'folder' ? confirm.folder.name : confirm.kind === 'tag' ? confirm.tag.name : undefined}
      description={confirm.kind === 'archive' ? t('libraryPage.confirmArchiveDescription', { count: confirm.count }) : confirm.kind === 'folder' ? t('libraryPage.confirmFolderDeleteDescription') : t('libraryPage.confirmTagDeleteDescription')}
      busy={confirmBusy}
      confirmLabel={confirm.kind === 'archive' ? t('shared.archive') : t('shared.delete')}
      onCancel={() => { if (!confirmBusy) setConfirm(null); }}
      onConfirm={() => { void runConfirmed(); }}
    />}
    {composer && <LinkComposer container={surfaceRef.current} onClose={() => setComposer(null)} onRefresh={refresh} />}
    {editor && <NameDialog editor={editor} folders={folders.data?.items ?? []} onClose={() => setEditor(null)} onSave={saveEditor} />}
  </section>;
}

function folderName(folders: LibraryFolder[], id: string | null) {
  if (!id) return translate('library:shared.unfiled');
  return folders.find((folder) => folder.id === id)?.name ?? translate('library:shared.unfiled');
}

function orderedFolders(folders: LibraryFolder[]) {
  const ids = new Set(folders.map((folder) => folder.id));
  const children = new Map<string | null, LibraryFolder[]>();
  const norm = (value: string) => value.normalize('NFKC').trim().toLowerCase();
  for (const folder of folders) {
    const parent = folder.parentId && ids.has(folder.parentId) ? folder.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(folder);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort((left, right) => norm(left.name).localeCompare(norm(right.name), intlLocale()) || left.id.localeCompare(right.id));
  const ordered: Array<{ folder: LibraryFolder; depth: number }> = [];
  const walk = (parent: string | null, depth: number) => {
    for (const folder of children.get(parent) ?? []) {
      ordered.push({ folder, depth });
      walk(folder.id, depth + 1);
    }
  };
  walk(null, 0);
  return ordered;
}

function descendantIds(folders: LibraryFolder[], id: string) {
  const children = new Map<string, string[]>();
  for (const folder of folders) {
    if (!folder.parentId) continue;
    const list = children.get(folder.parentId) ?? [];
    list.push(folder.id);
    children.set(folder.parentId, list);
  }
  const seen = new Set<string>([id]);
  const stack = [id];
  while (stack.length) {
    const currentId = stack.pop();
    if (!currentId) continue;
    for (const child of children.get(currentId) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      stack.push(child);
    }
  }
  return seen;
}

function FolderNav({ folders, tags, open, onClose, onEdit, onRequestDelete }: { folders: LibraryFolder[]; tags: LibraryTag[]; open: boolean; onClose: () => void; onEdit: (editor: Editor) => void; onRequestDelete: (target: LibraryDeleteTarget) => void }) {
  const { t } = useTranslation('library');
  const snapshot = useLibrarySnapshot();
  const [menu, setMenu] = useState<string | null>(null);
  const ordered = orderedFolders(folders);
  // Creating opens the same name dialog as renaming; the sheet closes first so dialogs never stack.
  const create = (editor: Editor) => { onClose(); onEdit(editor); };
  const body = <>
    {(Object.keys(viewKeys) as Array<keyof typeof viewKeys>).map((view) => <Button variant="row" size="bare" key={view} type="button" className="library-side-button" aria-current={snapshot.view === view && !snapshot.folderId ? 'page' : undefined} onClick={() => { patchLibrary({ view, folderId: '' }); onClose(); }}>{t(viewKeys[view])}</Button>)}
    <hr className="library-rule" />
    <div className="library-nav-section"><p className="library-meta">{t('shared.folders')}</p><Button variant="ghost" size="bare" type="button" className="library-btn library-more library-nav-add" aria-label={t('libraryPage.newFolder')} onClick={() => create({ kind: 'folder-create', parentId: null })}><Plus aria-hidden="true" className="size-4" /></Button></div>
    {ordered.map(({ folder, depth }) => <div key={folder.id}>
      <div className="library-folder-row" style={{ paddingLeft: depth * 12 }}>
        <Button variant="row" size="bare" type="button" className="library-side-button" aria-current={snapshot.folderId === folder.id ? 'page' : undefined} onClick={() => { patchLibrary({ view: 'all', folderId: folder.id }); onClose(); }}>{folder.name}</Button>
        <ActionMenu open={menu === folder.id} onOpenChange={open => setMenu(open ? folder.id : null)} trigger={<Button variant="ghost" size="bare" type="button" className="library-btn library-more" aria-label={t('shared.moreNamed', { name: folder.name })}><Ellipsis aria-hidden="true" className="size-4" /></Button>}>
        <ActionMenuItem onSelect={() => { setMenu(null); onEdit({ kind: 'folder-create', parentId: folder.id }); }}>{t('libraryPage.newSubfolder')}</ActionMenuItem>
        <ActionMenuItem onSelect={() => { setMenu(null); onEdit({ kind: 'folder-rename', folder }); }}>{t('shared.rename')}</ActionMenuItem>
        <ActionMenuItem onSelect={() => { setMenu(null); onEdit({ kind: 'folder-move', folder }); }}>{t('shared.move')}</ActionMenuItem>
        <ActionMenuItem variant="destructive" onSelect={() => { setMenu(null); onRequestDelete({ kind: 'folder', folder }); }}>{t('libraryPage.deleteEmptyFolder')}</ActionMenuItem>
        </ActionMenu>
      </div>
    </div>)}
    <hr className="library-rule" />
    <div className="library-nav-section"><p className="library-meta">{t('shared.tags')}</p><Button variant="ghost" size="bare" type="button" className="library-btn library-more library-nav-add" aria-label={t('libraryPage.newTag')} onClick={() => create({ kind: 'tag-create' })}><Plus aria-hidden="true" className="size-4" /></Button></div>
    {tags.map((tag) => <div key={tag.id} className="library-folder-row">
      <Button variant="row" size="bare" type="button" className="library-tag" aria-pressed={snapshot.tagIds.includes(tag.id)} onClick={() => patchLibrary({ tagIds: snapshot.tagIds.includes(tag.id) ? snapshot.tagIds.filter((item) => item !== tag.id) : [...snapshot.tagIds, tag.id] })}>{tag.name}</Button>
      <ActionMenu open={menu === `tag:${tag.id}`} onOpenChange={open => setMenu(open ? `tag:${tag.id}` : null)} trigger={<Button variant="ghost" size="bare" type="button" className="library-btn library-more" aria-label={t('shared.moreNamed', { name: tag.name })}><Ellipsis aria-hidden="true" className="size-4" /></Button>}>
        <ActionMenuItem aria-label={t('libraryPage.renameNamed', { name: tag.name })} onSelect={() => { setMenu(null); onEdit({ kind: 'tag-rename', tag }); }}>{t('shared.rename')}</ActionMenuItem>
        <ActionMenuItem variant="destructive" aria-label={t('libraryPage.deleteNamed', { name: tag.name })} onSelect={() => { setMenu(null); onRequestDelete({ kind: 'tag', tag }); }}>{t('shared.delete')}</ActionMenuItem>
      </ActionMenu>
    </div>)}
  </>;
  return <>
    <Surface as="nav" tone="sheet" className="library-panel library-folders" data-testid="library-folders" aria-label={t('libraryPage.foldersNav')}>{!open && body}</Surface>
    {open && <Modal workspace className="library-surface" title={t('libraryPage.foldersAndTags')} onClose={onClose}><section className="library-nav-sheet"><PanelHeader as="div" nav={{ close: { onClick: onClose, label: t('shared.close') } }}><h2 className="library-name">{t('libraryPage.foldersAndTags')}</h2></PanelHeader>{body}</section></Modal>}
  </>;
}

function LinkComposer({ container, onClose, onRefresh }: { container: HTMLElement | null; onClose: () => void; onRefresh: () => Promise<void> }) {
  const { t } = useTranslation('library');
  const [title, setTitle] = useState('');
  const [url, setUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const requestId = useRef(crypto.randomUUID());
  const save = async () => {
    if (!title.trim() || !url.trim() || saving) return;
    setSaving(true);
    try { await submitCommands([{ kind: 'material.create', input: { topicId: null, kind: 'link', title: title.trim(), uri: url.trim(), content: '' } }], requestId.current); await onRefresh(); onClose(); }
    catch (error) { toast.error(error instanceof Error ? error.message : t('libraryPage.saveFailed')); }
    finally { setSaving(false); }
  };
  return <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}><DialogContent container={container} aria-describedby={undefined} className="max-w-lg"><DialogHeader><DialogTitle>{t('libraryPage.addLink')}</DialogTitle></DialogHeader><form className="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void save(); }}><Input autoFocus required aria-label={t('libraryPage.linkTitle')} placeholder={t('libraryPage.linkTitle')} value={title} onChange={(event) => { setTitle(event.target.value); requestId.current = crypto.randomUUID(); }} /><Input type="url" required aria-label={t('libraryPage.linkUrl')} placeholder={t('libraryPage.linkUrl')} value={url} onChange={(event) => { setUrl(event.target.value); requestId.current = crypto.randomUUID(); }} /><DialogFooter><Button type="button" variant="outline" disabled={saving} onClick={onClose}>{t('shared.cancel')}</Button><Button type="submit" disabled={saving || !title.trim() || !url.trim()}>{t('shared.save')}</Button></DialogFooter></form></DialogContent></Dialog>;
}

function NameDialog({ editor, folders, onClose, onSave }: { editor: Editor; folders: LibraryFolder[]; onClose: () => void; onSave: (value: string) => Promise<void> }) {
  const { t } = useTranslation('library');
  const initial = editor.kind === 'folder-rename' ? editor.folder.name : editor.kind === 'tag-rename' ? editor.tag.name : editor.kind === 'material-rename' ? editor.title : '';
  const [value, setValue] = useState(initial);
  const excluded = editor.kind === 'folder-move' ? descendantIds(folders, editor.folder.id) : new Set<string>();
  const label = editor.kind === 'folder-move' ? t('libraryPage.moveFolder') : editor.kind === 'tag-rename' ? t('libraryPage.renameTag') : editor.kind === 'tag-create' ? t('libraryPage.newTag') : editor.kind === 'material-rename' ? t('libraryPage.renameMaterial') : editor.kind === 'folder-rename' ? t('libraryPage.renameFolder') : editor.parentId ? t('libraryPage.newSubfolder') : t('libraryPage.newFolder');
  const fieldLabel = editor.kind === 'tag-rename' ? t('libraryPage.tagName') : editor.kind === 'tag-create' ? t('libraryPage.newTagName') : editor.kind === 'material-rename' ? t('libraryPage.materialName') : editor.kind === 'folder-create' && !editor.parentId ? t('libraryPage.newFolderName') : t('libraryPage.folderName');
  return <Modal workspace className="library-surface" title={label} onClose={onClose}>
    <section>
      <h2 className="library-name">{label}</h2>
      {editor.kind === 'folder-move' ? <NativeSelect className="library-select mt-3 w-full" aria-label={t('libraryPage.moveToFolder')} value={value} onChange={(event) => setValue(event.target.value)}>
        <option value="">{t('shared.unfiled')}</option>
        {folders.filter((folder) => !excluded.has(folder.id)).map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
      </NativeSelect> : <Input autoFocus className="library-search mt-3 w-full" aria-label={fieldLabel} value={value} onChange={(event) => setValue(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void onSave(value.trim()); } }} />}
      <div className="mt-3 flex gap-2">
        <Button variant="default" size="bare" type="button" className="library-btn library-btn-primary" onClick={() => { void onSave(editor.kind === 'folder-move' ? value : value.trim()); }}>{t('shared.save')}</Button>
        <Button variant="outline" size="bare" type="button" className="library-btn" onClick={onClose}>{t('shared.cancel')}</Button>
      </div>
    </section>
  </Modal>;
}

function BatchDialog({ mode, ids, topics, folders, tags, onClose, applyBatch }: {
  mode: 'move' | 'tags' | 'tasks' | 'ask';
  ids: string[];
  topics: Topic[];
  folders: LibraryFolder[];
  tags: LibraryTag[];
  onClose: () => void;
  applyBatch: (ids: string[], build: (item: MaterialDetail) => Command) => Promise<{ ok: boolean; text: string }>;
}) {
  const { t } = useTranslation('library');
  const snapshot = useLibrarySnapshot();
  const [folderId, setFolderId] = useState('');
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [tagMode, setTagMode] = useState<'add' | 'remove' | 'replace'>('add');
  const [taskIds, setTaskIds] = useState<string[]>([]);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<AnswerResult | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const idKey = ids.join(',');
  useEffect(() => {
    if (!idKey || mode === 'ask') return;
    let gone = false;
    void Promise.all(idKey.split(',').filter(Boolean).map((itemId) => api<MaterialDetail>(`/api/v1/library/materials/${itemId}`))).catch(() => { if (!gone) setNotice(''); });
    return () => { gone = true; };
  }, [idKey, mode]);
  const apply = async () => {
    setBusy(true);
    setNotice('');
    const nextTags = (item: MaterialDetail) => {
      const current = item.tags.map((tag) => tag.id);
      if (tagMode === 'replace') return tagIds;
      if (tagMode === 'remove') return current.filter((itemId) => !tagIds.includes(itemId));
      return [...new Set([...current, ...tagIds])];
    };
    const outcome = mode === 'move'
      ? await applyBatch(ids, (item) => ({ kind: 'material.organize', targetId: item.id, expectedRevision: item.revision, input: { expectedOrganizationRevision: item.organizationRevision, folderId: folderId || null } }))
      : mode === 'tags'
        ? await applyBatch(ids, (item) => ({ kind: 'material.organize', targetId: item.id, expectedRevision: item.revision, input: { expectedOrganizationRevision: item.organizationRevision, tagIds: nextTags(item) } }))
        : taskIds.length
          ? await applyBatch(ids, (item) => ({ kind: 'material.links', targetId: item.id, expectedRevision: item.revision, input: { expectedOrganizationRevision: item.organizationRevision, addTaskIds: taskIds, removeTaskIds: [], removeInlineReferences: false, expectedTaskRevisions: {} } }))
          : { ok: false, text: '' };
    setBusy(false);
    if (!outcome.ok) { if (outcome.text) setNotice(outcome.text); return; }
    const count = ids.length;
    if (mode === 'move') toast.success(t('libraryPage.movedToast', { n: count, folder: folderId ? folders.find((folder) => folder.id === folderId)?.name ?? t('shared.unfiled') : t('shared.unfiled') }));
    else if (mode === 'tags') toast.success(t('libraryPage.taggedToast', { n: count }));
    else if (mode === 'tasks') toast.success(t('libraryPage.linkedToast', { n: count }));
    onClose();
  };
  const ask = async () => {
    const result = await api<AnswerResult>('/api/v1/library/answers', { method: 'POST', body: JSON.stringify({ requestKey: crypto.randomUUID(), question, filters: libraryFilters(snapshot) }) });
    setAnswer(result);
  };
  return <Modal workspace className="library-surface" title={mode === 'ask' ? t('libraryPage.askMaterials') : t('libraryPage.bulkOrganize')} onClose={onClose}>
    <section>
      <PanelHeader as="div" className="gap-2" nav={{ close: { onClick: onClose, label: t('shared.close') } }}><h2 className="library-name">{mode === 'move' ? t('shared.move') : mode === 'tags' ? t('shared.tags') : mode === 'tasks' ? t('libraryPage.linkTasks') : t('libraryPage.askMaterials')}</h2></PanelHeader>
      {mode === 'move' && <NativeSelect className="library-select mt-3 w-full" aria-label={t('libraryPage.moveToFolder')} value={folderId} onChange={(event) => setFolderId(event.target.value)}><option value="">{t('shared.unfiled')}</option>{folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}</NativeSelect>}
      {mode === 'tags' && <div className="mt-3 space-y-2">
        <label className="flex items-center gap-2"><Radio  name="library-tag-mode" checked={tagMode === 'add'} onChange={() => setTagMode('add')} />{t('libraryPage.addSelectedTags')}</label>
        <label className="flex items-center gap-2"><Radio  name="library-tag-mode" checked={tagMode === 'remove'} onChange={() => setTagMode('remove')} />{t('libraryPage.removeSelectedTags')}</label>
        <label className="flex items-center gap-2"><Radio  name="library-tag-mode" checked={tagMode === 'replace'} onChange={() => setTagMode('replace')} />{t('libraryPage.replaceAllTags')}</label>
        {tags.map((tag) => <label key={tag.id} className="flex items-center gap-2"><Checkbox  checked={tagIds.includes(tag.id)} onChange={(event) => setTagIds((current) => event.target.checked ? [...current, tag.id] : current.filter((item) => item !== tag.id))} />{tag.name}</label>)}
      </div>}
      {mode === 'tasks' && <TaskLinkPicker selectedIds={taskIds} onChange={setTaskIds} />}
      {mode === 'ask' && <>
        <Textarea className="library-search mt-3 h-24 w-full py-2" aria-label={t('libraryPage.askField')} value={question} onChange={(event) => setQuestion(event.target.value)} />
        <Button variant="default" size="bare" type="button" className="library-btn library-btn-primary mt-2" onClick={() => { void ask().catch((error) => toast.error(error instanceof ApiError ? error.message : t('libraryPage.askFailed'))); }}>{t('libraryPage.ask')}</Button>
        {answer?.status === 'model_unavailable' && <p className="library-meta mt-3">{t('libraryPage.modelRequired')}</p>}
        {answer?.status === 'insufficient' && <p className="library-meta mt-3">{t('libraryPage.insufficient')}</p>}
        {answer?.paragraphs.map((paragraph, index) => <BodyText key={index} text={`${paragraph.text} ${paragraph.citationIds.join(' ')}`} className="mt-3" />)}
        {answer?.citations.map((citation) => <Button variant="card" size="bare" key={citation.id} type="button" className="library-quote mt-2 block w-full p-2 text-left" aria-label={`${citation.id} · ${citation.titleSnapshot}`} onClick={() => { patchLibrary({ preview: { materialId: citation.materialId, revision: typeof citation.revision === 'number' ? citation.revision : null, chunkId: citation.chunkId || null } }); onClose(); }}><span className="library-meta">{citation.id} · {citation.titleSnapshot}</span><span className="mt-1 block whitespace-pre-wrap text-sm">{citation.quote}</span></Button>)}
      </>}
      {notice && <p className="library-meta mt-3">{notice}</p>}
      {mode !== 'ask' && <Button variant="default" size="bare" type="button" className="library-btn library-btn-primary mt-3" disabled={busy} onClick={() => { void apply(); }}>{t('libraryPage.apply')}</Button>}
      <p className="sr-only">{topics.length}</p>
    </section>
  </Modal>;
}
