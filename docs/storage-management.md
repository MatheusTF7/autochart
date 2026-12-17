# Storage management

In the desktop app, **Settings → Storage** measures the current folders and
shows the total file size, the bytes that can be cleaned there, and a breakdown
by category. The section starts collapsed, with the totals and chart visible.
Expand **Storage** for categories and cleanup, then **Folders and sizes** to see locations, model folders and
individual project sizes. **Refresh** measures again without running Python or
loading a model. Incomplete model downloads count at their current file size.
Opening Settings again within a minute reuses the last measurement when no
storage operation ran since; Refresh, a changed folder, the end of a job and
every cleanup always measure again. Project titles are read from each
`song.json` once and kept until that file changes.

The total covers configured projects and models, the current cache, known
legacy cache roots, SW's environment/checkpoint/package cache/working audio,
the app profile (including updates), and the installation in packaged builds.
Nested paths are excluded from their parent category to avoid counting the
same path twice. Sizes are sums of file lengths, rather than allocated disk
blocks: hard links, compression and filesystem allocation can change actual
disk use. Links and junctions are skipped, and unreadable or skipped paths make
the displayed total partial. Older custom folders no longer recorded in
settings, exported songs and the operating system's Trash are outside the
inventory. The source checkout itself is not counted as an app installation.

Cleanup is available separately for Melsplit, SW and Demucs separations,
analysis/audio copies, job files and logs, video previews, and project export
conversions. Separation categories include both audio stems and mel tables;
their next use may require separating or analyzing the song again. Job logs
are lost when that category is cleared. Project audio, artwork, charts, takes
and source backgrounds are preserved. Unknown cache files and unowned legacy
folders are shown for inspection, without an automatic delete action.
Export conversions count as cleanable only inside library project folders
(song ids); an `.export-cache` in any other folder is measured with projects
and left alone. Folders a cleanup empties are removed too, below the first
level of the cache or a project's folder; a folder holding another storage
root is never removed.

Models are removed through the existing **Models** controls, which retain
components needed by another model. SW's checkpoint and private Python
environment are separate: **Remove environment** removes only `.venv`, keeps
the checkpoint, and updates SW readiness in every window. SW must be prepared
again before use. If the removal stops partway (on Windows, a file in use),
the kept SW status is forgotten anyway and the tool is checked again, so no
window keeps showing a half-removed environment as ready. Cleanup also offers its `.work` audio and `.pip-cache`
package downloads independently; clearing downloads keeps installed packages.

New SW setups set `PIP_CACHE_DIR` to the tool's `.pip-cache`, including when
setup is run from the command line. This does not move earlier downloads.
The platform's default shared pip cache (or `PIP_CACHE_DIR` from the app's
environment) is shown separately, outside the Autochart total, because files
cannot be attributed to one application. It is read-only here. A custom pip
configuration can use another path; inspect that configuration manually.

Deleting a project in the Library sends the project folder, including its
`.export-cache`, to the system Trash. Generation caches are shared and remain
until cleaned in Storage. Deleting a project therefore does not necessarily
free disk space immediately; empty the system Trash as needed.

Every cleanup requires an in-app confirmation identifying the category, paths
and maximum file size. Main resolves the paths from current settings and checks
ownership, directory/file identities and overlapping project/model folders.
Generation, downloads, SW preparation, exports and other storage operations
cannot overlap cleanup, including across windows: storage IPC calls
(`usesStorageChannel` in `electron/storageManager.cjs`) and cache media
lookups through the media protocol are counted by the storage gate. A cleanup
confirmed while a short call is in flight waits up to two seconds for it
instead of failing. Files already being read by the preview decoders are
canceled before deletion. `settings:clearStorage` answers
`{ ok, code, removedBytes }` rather than throwing (BUSY, STALE, OVERLAP,
UNCHECKED, UNOWNED, LINK, UNKNOWN, or a filesystem code such as EBUSY), and
Storage shows what the code means and how much was freed before a failure;
it then measures again to show what remains.

Run `npm run test:storage` for the filesystem/security harness and real Electron
Settings/preload checks; both run main's cleanup (`runStorageCleanup`) and
channel list rather than copies. Both use synthetic files in temporary directories;
the UI runner isolates the Electron profile and removes it after the process
exits. No real projects, Python, models, GPU or network access are needed.
