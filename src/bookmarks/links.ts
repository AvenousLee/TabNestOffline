// Page side of the bookmark mirror: turn it on or off for a space. The background worker does the rest.

import { loadKey, removeKeys, saveKey } from '../storage/storage';
import { linkKey, type BookmarkLink } from './mirror';

/** Only inside the installed extension (not the localhost preview). */
export const canMirrorBookmarks = () => typeof chrome !== 'undefined' && !!chrome.permissions && !!chrome.runtime?.id;

/** Ask for the bookmarks permission. Must run straight from a click; answers yes without asking if already given. */
export function requestBookmarkAccess(): Promise<boolean> {
  if (!canMirrorBookmarks()) return Promise.resolve(false);
  return chrome.permissions.request({ permissions: ['bookmarks'] }).catch(() => false);
}

export const loadBookmarkLink = (spaceId: string) => loadKey<BookmarkLink>(linkKey(spaceId));

/** Start mirroring: the background worker makes (or finds) the folder. */
export const linkSpaceToBookmarks = (spaceId: string) => saveKey(linkKey(spaceId), { folderId: '', cols: {}, cards: {} } satisfies BookmarkLink);

/** Stop mirroring; optionally delete the folder from Chrome's bookmarks. */
export async function unlinkSpaceFromBookmarks(spaceId: string, removeFolder: boolean): Promise<void> {
  const link = await loadBookmarkLink(spaceId);
  await removeKeys([linkKey(spaceId)]);
  if (removeFolder && link?.folderId && chrome.bookmarks) await chrome.bookmarks.removeTree(link.folderId).catch(() => undefined);
}

/** Open Chrome's bookmark manager at the space's folder. */
export function showBookmarkFolder(folderId: string) {
  void chrome.tabs.create({ url: `chrome://bookmarks/?id=${folderId}` });
}
