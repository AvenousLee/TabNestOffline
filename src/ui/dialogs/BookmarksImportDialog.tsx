import { useEffect, useState } from 'react';
import { useStore } from '../../store/store';
import { hasBookmarkAccess, linkSpaceToBookmarks, listBookmarkFolders, requestBookmarkAccess, type FolderChoice } from '../../bookmarks/links';
import { Modal } from '../Modal';
import { Icon } from '../icons';

/** Load Chrome's bookmark folders once access is given. */
export function useBookmarkFolders(exceptSpaceId?: string) {
  const [access, setAccess] = useState<boolean | undefined>();
  const [folders, setFolders] = useState<FolderChoice[] | undefined>();
  useEffect(() => {
    void hasBookmarkAccess().then(setAccess);
  }, []);
  useEffect(() => {
    if (access) void listBookmarkFolders(exceptSpaceId).then(setFolders);
  }, [access, exceptSpaceId]);
  // Straight from the click: Chrome asks once for access to the bookmarks.
  const ask = () => void requestBookmarkAccess().then(setAccess);
  return { access, folders, ask };
}

export const countText = (f: FolderChoice) =>
  [f.folders && `${f.folders} ${f.folders === 1 ? 'folder' : 'folders'}`, f.bookmarks && `${f.bookmarks} ${f.bookmarks === 1 ? 'bookmark' : 'bookmarks'}`].filter(Boolean).join(', ') || 'empty';

export function AllowBookmarks({ onAllow }: { onAllow: () => void }) {
  return (
    <div className="bm-allow">
      <p className="muted small">TabNest needs your OK to read and change your Chrome bookmarks. Chrome asks once.</p>
      <button type="button" className="btn primary" onClick={onAllow}>
        <Icon name="bookmark" size={14} /> Allow access to bookmarks
      </button>
    </div>
  );
}

/** Pick Chrome bookmark folders (e.g. the Bookmarks bar); each becomes a space whose sub folders are its collections. */
export function BookmarksImportDialog({ onClose }: { onClose: () => void }) {
  const s = useStore();
  const { access, folders, ask } = useBookmarkFolders();
  const [picked, setPicked] = useState<string[]>([]);
  const toggle = (id: string) => setPicked((old) => (old.includes(id) ? old.filter((x) => x !== id) : [...old, id]));
  // Picking a folder rules out folders inside it and around it (they'd hold the same bookmarks).
  const blocked = (f: FolderChoice) =>
    picked.some((id) => {
      if (id === f.id) return false;
      const p = folders!.find((x) => x.id === id)!;
      return f.path.startsWith(`${p.path} › `) || p.path.startsWith(`${f.path} › `);
    });

  const add = () => {
    const chosen = folders!.filter((f) => picked.includes(f.id));
    let first = '';
    for (const f of chosen) {
      const id = s.addSpace(f.title);
      first ||= id;
      void linkSpaceToBookmarks(id, f.id);
    }
    if (first) s.setActive(first);
    s.showToast(chosen.length === 1 ? `Added ${chosen[0].title}. Its bookmarks show up in a moment.` : `Added ${chosen.length} spaces. Their bookmarks show up in a moment.`);
    onClose();
  };

  return (
    <Modal
      title="Spaces from Chrome bookmarks"
      onClose={onClose}
      wide
      footer={
        <>
          <span className="grow" />
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!picked.length} onClick={add}>
            {picked.length ? `Add ${picked.length} ${picked.length === 1 ? 'space' : 'spaces'}` : 'Tick a folder first'}
          </button>
        </>
      }
    >
      <p className="muted small">
        Each folder you tick becomes a space. The folders inside it become collections, and bookmarks that aren’t in a folder go into “Loose bookmarks”. Organise them in TabNest and
        Chrome’s bookmarks change too (and the other way round).
      </p>
      {access === false && <AllowBookmarks onAllow={ask} />}
      {access && !folders && <p className="muted small">Reading your bookmarks…</p>}
      {folders && (
        <div className="cal-choose bm-folders">
          {folders.map((f) => {
            const off = !!f.taken || blocked(f);
            return (
              <label key={f.id} className={`check cal-choose-row${off ? ' off' : ''}`} style={{ paddingLeft: 4 + f.depth * 18 }} title={f.taken ?? (blocked(f) ? 'Inside or around a folder you ticked' : f.path)}>
                <input type="checkbox" checked={picked.includes(f.id)} disabled={off} onChange={() => toggle(f.id)} />
                <Icon name={f.depth === 0 ? 'bookmark' : 'folder'} size={14} />
                <span className="cal-choose-name">{f.title}</span>
                <span className="muted small">{f.taken ?? countText(f)}</span>
              </label>
            );
          })}
        </div>
      )}
      <p className="muted small">Folders deeper down stay in Chrome only. Deleting the space in TabNest keeps the bookmarks.</p>
    </Modal>
  );
}
