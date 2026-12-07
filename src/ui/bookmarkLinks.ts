// One click to bring all of Chrome's bookmarks into one TabNest space (each folder a collection),
// and the state of that for the sidebar and Settings.

import { useEffect, useState } from 'react';
import { useStore } from '../store/store';
import { canMirrorBookmarks, hasBookmarkAccess, linkAllToSpace, requestBookmarkAccess, unlinkSpaceFromBookmarks } from '../bookmarks/links';
import { isTopFolder, type BookmarkLink } from '../bookmarks/mirror';
import { ALL_SPACE_NAME } from '../bookmarks/mirrorAll';

async function links(): Promise<Record<string, BookmarkLink>> {
  const all = await chrome.storage.local.get(null);
  return Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith('bmlink:')).map(([k, v]) => [k.slice('bmlink:'.length), v as BookmarkLink]));
}
const allSpaceIn = (l: Record<string, BookmarkLink>) => Object.entries(l).find(([, x]) => x.mode === 'all')?.[0];

export interface AllBookmarks {
  access: boolean;
  /** The space holding all bookmarks, if there is one. */
  spaceId?: string;
}

/** Whether all bookmarks are in a space; kept up to date. Undefined outside the extension or while loading. */
export function useAllBookmarks(): AllBookmarks | undefined {
  const [state, setState] = useState<AllBookmarks>();
  useEffect(() => {
    if (!canMirrorBookmarks()) return;
    let alive = true;
    const load = async () => {
      const access = await hasBookmarkAccess();
      const spaceId = allSpaceIn(await links());
      if (alive) setState({ access, spaceId });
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
  }, []);
  return state;
}

/**
 * Click handler: ask for access (Chrome asks once), then put all bookmarks in the space "Chrome bookmarks" (made, or
 * reused if one of that name isn't linked). The background worker fills it in and keeps both sides the same.
 * `open`: show the space afterwards.
 */
export function useLinkAllBookmarks(open = true): () => void {
  const s = useStore();
  return () =>
    void requestBookmarkAccess().then(async (ok) => {
      if (!ok) return;
      const current = await links();
      const already = allSpaceIn(current);
      if (already) {
        if (open) s.setActive(already);
        return;
      }
      // Spaces linked to Chrome's own top folders (Bookmarks bar, Other bookmarks) would hold the same bookmarks: unlink them.
      const tops = new Set(((await chrome.bookmarks.getTree())[0].children ?? []).filter(isTopFolder).map((n) => n.id));
      for (const [id, l] of Object.entries(current)) {
        if (tops.has(l.folderId)) {
          await unlinkSpaceFromBookmarks(id, false);
          delete current[id];
        }
      }
      const again = useStore.getState().spaces.find((x) => x.name === ALL_SPACE_NAME && !current[x.id]);
      const id = again?.id ?? s.addSpace(ALL_SPACE_NAME);
      await linkAllToSpace(id);
      if (open) s.setActive(id);
      else if (!again) s.openSettings(); // making a space opens it; stay on Settings
      s.showToast(`All your Chrome bookmarks are in “${ALL_SPACE_NAME}”: each folder is a collection.`);
    });
}

/** Stop keeping the "all bookmarks" space and Chrome the same. The space and the bookmarks both stay. */
export const unlinkAllBookmarks = (spaceId: string) => unlinkSpaceFromBookmarks(spaceId, false);
