// One click to bring all of Chrome's bookmarks into TabNest, and the state of that for the sidebar and Settings.

import { useEffect, useState } from 'react';
import { useStore } from '../store/store';
import { canMirrorBookmarks, hasBookmarkAccess, linkSpaceToBookmarks, listBookmarkFolders, requestBookmarkAccess, unlinkSpaceFromBookmarks, type FolderChoice } from '../bookmarks/links';

export interface BookmarkTops {
  access: boolean;
  /** Chrome's top folders (Bookmarks bar, Other bookmarks, …) already shown as spaces. */
  linked: FolderChoice[];
  /** …and those that could still be added. */
  todo: FolderChoice[];
}

/** Which of Chrome's top folders are spaces; kept up to date. Undefined outside the extension or while loading. */
export function useBookmarkTops(): BookmarkTops | undefined {
  const [state, setState] = useState<BookmarkTops>();
  const spaces = useStore((s) => s.spaces.length);
  useEffect(() => {
    if (!canMirrorBookmarks()) return;
    let alive = true;
    const load = async () => {
      const access = await hasBookmarkAccess();
      const tops = access ? (await listBookmarkFolders()).filter((f) => f.depth === 0) : [];
      if (alive) setState({ access, linked: tops.filter((f) => f.spaceId), todo: tops.filter((f) => !f.taken) });
    };
    void load();
    const onChange = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && Object.keys(changes).some((k) => k.startsWith('bmlink:'))) void load();
    };
    chrome.storage.onChanged.addListener(onChange);
    chrome.permissions.onAdded?.addListener(load);
    return () => {
      alive = false;
      chrome.storage.onChanged.removeListener(onChange);
      chrome.permissions.onAdded?.removeListener(load);
    };
  }, [spaces]);
  return state;
}

/**
 * Click handler: ask for access (Chrome asks once), then make a space for each of Chrome's top folders that
 * isn't one yet (Bookmarks bar, Other bookmarks, …). A space of the same name that isn't linked (e.g. from an
 * earlier time) is reused instead of making a second one. The background worker fills them in and keeps them the same.
 * `open`: show the first new space afterwards.
 */
export function useLinkAllBookmarks(open = true): () => void {
  const s = useStore();
  return () =>
    void requestBookmarkAccess().then(async (ok) => {
      if (!ok) return;
      const tops = (await listBookmarkFolders()).filter((f) => f.depth === 0 && !f.taken);
      const linked = new Set(Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith('bmlink:')).map((k) => k.slice('bmlink:'.length)));
      let first = '';
      for (const f of tops) {
        const again = useStore.getState().spaces.find((x) => x.name === f.title && !linked.has(x.id));
        const id = again?.id ?? s.addSpace(f.title);
        linked.add(id);
        first ||= id;
        await linkSpaceToBookmarks(id, f.id);
      }
      if (open && first) s.setActive(first);
      else if (!open) s.openSettings(); // making a space opens it; stay on Settings
      s.showToast(tops.length ? `Added ${tops.map((t) => t.title).join(' and ')} from Chrome bookmarks.` : 'Your Chrome bookmarks are already in TabNest.');
    });
}

/** Stop linking the spaces made from Chrome's top folders. The spaces and the bookmarks both stay. */
export async function unlinkAllBookmarks(tops: BookmarkTops) {
  for (const f of tops.linked) await unlinkSpaceFromBookmarks(f.spaceId!, false);
}
