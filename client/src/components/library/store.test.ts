import { afterEach, expect, it } from 'vitest';
import { clearLibraryFilters, getLibrarySnapshot, patchLibrary } from './store.js';

const initial = getLibrarySnapshot();
afterEach(() => patchLibrary(initial));

it('clears menu filters while keeping the current folder, view, linked task and search', () => {
  patchLibrary({ folderId: 'folder', view: 'archived', query: 'notes', taskId: 'task',
    kind: 'link', taskTopicId: 'topic', tagIds: ['tag'], cursor: 40, selectedIds: ['material'] });
  clearLibraryFilters();
  expect(getLibrarySnapshot()).toMatchObject({
    folderId: 'folder', view: 'archived', query: 'notes', taskId: 'task',
    kind: '', taskTopicId: '', tagIds: [], cursor: 0, selectedIds: [],
  });
});
