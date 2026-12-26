import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { askConfirm } from "../components/ConfirmDialog.jsx";
import OfficialChartNote from "../components/OfficialChartNote.jsx";
import ProgressRing from "../components/ProgressRing.jsx";
import SongCover from "../components/SongCover.jsx";
import { formatSize } from "../data/generationCatalog.js";
import { PARTS } from "../data/modelFamilies.js";
import useCoverAccent from "../hooks/useCoverAccent.js";
import { currentLanguage, t, tn, useLanguage } from "../i18n/index.js";
import { I } from "../icons.jsx";
import {
  CATALOG_PARTS, NO_FILTERS, catalogGenres, catalogSummary, duplicateIds, filterCatalog, isIncomplete, sortCatalog,
} from "../lib/catalog.js";
import { coverArtSeed } from "../lib/coverArt/render.js";
import {
  addCatalogFolder, catalogSongProblem, getSongCatalog, openCatalogProject, openSongCatalog, removeCatalogFolder,
  revealInCatalog, scanCatalog, stopCatalogScan, subscribeSongCatalog,
} from "../services/songCatalog.js";
import { recordToImported } from "../services/songLibrary.js";
import { PartIcon, PartSlotDots } from "./generate/parts.jsx";

const ROW_HEIGHT = 60;
const LETTERS = { easy: "E", medium: "M", hard: "H", expert: "X" };
const numbers = (value) => Number(value).toLocaleString(currentLanguage());

// The page unmounts whenever another one opens; coming back finds it as it was.
let remembered = { filters: NO_FILTERS, sort: { by: "title", descending: false }, overview: true, songId: "" };

const partLabel = (part) => (part === "keys" ? t("Keys") : t(PARTS.find((item) => item.id === part)?.label));
const partIcon = (part) => <PartIcon part={part === "keys" ? "other" : part} />;
// Vocals ("V") have no difficulties: their one dot is lit when they're there.
const filledSlots = (letters = "") => letters === "V" ? { expert: true } : Object.fromEntries(Object.entries(LETTERS).map(([difficulty, letter]) => [difficulty, letters.includes(letter)]));

function showLabel(show) {
  switch (show) {
    case "projects": return t("Opened as projects");
    case "no-chart": return t("Without a chart");
    case "incomplete": return t("Missing difficulties");
    case "duplicates": return t("Repeated");
    case "problems": return t("Can't be opened");
    case "ai": return t("Generated with Autochart");
    default: return t("Every song");
  }
}

function songLength(ms) {
  if (!ms) return "";
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function totalLength(ms) {
  const minutes = Math.round(ms / 60000);
  if (!minutes) return "–";
  return minutes < 60 ? t("{count} min", { count: minutes }) : t("{hours} h {minutes} min", { hours: numbers(Math.floor(minutes / 60)), minutes: minutes % 60 });
}

// A native select over a button that shows the choice, as in Settings.
export function FilterSelect({ label, value, idle, options, onChange }) {
  const current = options.find((option) => option.value === value) || options[0];
  return (
    <label className={"btn-quiet catalog-select" + (value !== idle ? " is-on" : "")}>
      <span>{value === idle ? label : current.label}</span>
      <I.chev aria-hidden="true" />
      <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  );
}

export function Meter({ part = 0, total = 0 }) {
  return (
    <span className="catalog-meter" aria-hidden="true">
      <i style={{ width: `${total ? (part / total) * 100 : 0}%` }} />
    </span>
  );
}

// The selected folder in numbers. Each line filters the list by itself.
function Overview({ songs, duplicates, filters, onFilter }) {
  const summary = useMemo(() => catalogSummary(songs, duplicates), [songs, duplicates]);
  const genres = useMemo(() => catalogGenres(songs), [songs]);
  const toggle = (key, value, idle = "") => onFilter({ [key]: filters[key] === value ? idle : value });
  const tiles = [
    { label: t("Songs"), value: numbers(summary.songs) },
    { label: t("Artists"), value: numbers(summary.artists) },
    {
      label: t("Playing time"),
      value: totalLength(summary.lengthMs),
      note: summary.lengthMs && summary.withoutLength ? tn(summary.withoutLength, "{count} song doesn't say its length", "{count} songs don't say their length") : "",
    },
    { label: t("On disk"), value: formatSize(summary.bytes) || "–" },
  ];
  return (
    <section className="catalog-overview" aria-label={t("Overview")}>
      <dl className="catalog-tiles">
        {tiles.map((tile) => (
          <div key={tile.label}>
            <dt>{tile.label}</dt>
            <dd>{tile.value}</dd>
            {tile.note && <small>{tile.note}</small>}
          </div>
        ))}
      </dl>
      <div className="catalog-cards">
        <div className="catalog-card">
          <h3>{t("Charted parts")}</h3>
          {CATALOG_PARTS.map((part) => {
            const count = summary.parts[part];
            const without = summary.songs - count;
            return (
              <div className="catalog-line has-rest" key={part}>
                <button type="button" aria-pressed={filters.part === `with:${part}`} onClick={() => toggle("part", `with:${part}`)} disabled={!count}
                  title={t("Show songs with {part}", { part: partLabel(part) })}>
                  <span className="catalog-line-name">{partIcon(part)}{partLabel(part)}</span>
                  <Meter part={count} total={summary.songs} />
                  <b>{numbers(count)}</b>
                </button>
                <button type="button" className="catalog-rest" aria-pressed={filters.part === `without:${part}`} onClick={() => toggle("part", `without:${part}`)} disabled={!without}
                  title={t("Show songs without {part}", { part: partLabel(part) })}>
                  {t("{count} without", { count: numbers(without) })}
                </button>
              </div>
            );
          })}
        </div>
        <div className="catalog-card">
          <h3>{t("Worth a look")}</h3>
          {["no-chart", "incomplete", "duplicates", "problems", "ai", "projects"].map((show) => (
            <div className="catalog-line" key={show}>
              <button type="button" className="is-plain" aria-pressed={filters.show === show} onClick={() => toggle("show", show, "all")} disabled={!summary.shows[show]}>
                <span className="catalog-line-name">{showLabel(show)}</span>
                <b>{numbers(summary.shows[show])}</b>
              </button>
            </div>
          ))}
        </div>
        {genres.length > 0 && (
          <div className="catalog-card">
            <h3>{t("Top genres")}</h3>
            {genres.slice(0, 6).map((genre) => (
              <div className="catalog-line" key={genre.name}>
                <button type="button" aria-pressed={filters.genre === genre.name} onClick={() => toggle("genre", genre.name)}>
                  <span className="catalog-line-name" title={genre.name}>{genre.name}</span>
                  <Meter part={genre.count} total={genres[0].count} />
                  <b>{numbers(genre.count)}</b>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

const CatalogRow = memo(function CatalogRow({ song, top, selected, onSelect, onOpen }) {
  useLanguage();
  return (
    <div className={"row catalog-row" + (selected ? " sel" : "")} style={{ top, height: ROW_HEIGHT - 4 }}>
      <button type="button" className="catalog-row-select" aria-pressed={selected}
        aria-label={song.artist ? t("{title} by {artist}", { title: song.title, artist: song.artist }) : song.title}
        onClick={() => onSelect(song.id)} onDoubleClick={() => onOpen(song)}>
        <span className="catalog-thumb">
          {song.coverUrl ? <img src={song.coverUrl} alt="" loading="lazy" decoding="async" draggable={false} /> : <I.music aria-hidden="true" />}
        </span>
        <span className="catalog-cell">
          <span className="rt-title">
            <span className="ttl">{song.title}</span>
            {song.projectId && <span className="badge purple">{t("Project")}</span>}
            {catalogSongProblem(song) ? <span className="badge red">{t("Can't be opened")}</span> : !song.chart && <span className="badge plain">{t("No chart")}</span>}
          </span>
          <span className="rt-sub">{song.artist || t("Unknown artist")}</span>
        </span>
        <span className="rcol">{song.album}</span>
        <span className="catalog-parts">
          {CATALOG_PARTS.filter((part) => song.parts?.[part]).map((part) => (
            <span key={part} title={partLabel(part)}>{partIcon(part)}<PartSlotDots filled={filledSlots(song.parts[part])} single={part === "vocals"} /></span>
          ))}
        </span>
        <span className="rcol num">{song.year}</span>
        <span className="rcol num">{songLength(song.lengthMs)}</span>
      </button>
    </div>
  );
});

// Only the rows on screen exist, so a catalog of thousands scrolls like a short one.
export function SongRows({ songs, scroller, selectedId, onSelect, onOpen, Row = CatalogRow }) {
  const listRef = useRef(null);
  const [range, setRange] = useState([0, 20]);
  const measure = useCallback(() => {
    const list = listRef.current;
    if (!list || !scroller) return;
    const above = scroller.getBoundingClientRect().top - list.getBoundingClientRect().top;
    const first = Math.max(0, Math.floor(above / ROW_HEIGHT) - 6);
    const last = Math.max(first, Math.ceil((above + scroller.clientHeight) / ROW_HEIGHT) + 6);
    setRange((current) => (current[0] === first && current[1] === last ? current : [first, last]));
  }, [scroller]);
  useLayoutEffect(() => {
    if (!scroller) return undefined;
    measure();
    scroller.addEventListener("scroll", measure, { passive: true });
    // The content too: the overview above the list opening or wrapping moves the rows.
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    observer.observe(listRef.current.closest(".catalog-content"));
    return () => {
      scroller.removeEventListener("scroll", measure);
      observer.disconnect();
    };
    // Never on every draw: measuring sets state, and that could go round forever.
  }, [scroller, measure]);
  return (
    <div className="catalog-rows" ref={listRef} style={{ height: songs.length * ROW_HEIGHT }}>
      {songs.slice(range[0], range[1]).map((song, index) => (
        <Row key={song.id} song={song} top={(range[0] + index) * ROW_HEIGHT} selected={song.id === selectedId} onSelect={onSelect} onOpen={onOpen} />
      ))}
    </div>
  );
}

function CatalogDetail({ song, folder, repeated, opening, theme, onOpen, onReveal }) {
  useLanguage();
  const cover = useMemo(() => ({ artist: song.artist, cover: song.coverUrl, artSeed: coverArtSeed(song.title, song.artist) }), [song]);
  const { tint } = useCoverAccent(cover, theme);
  const problem = catalogSongProblem(song);
  const separator = folder?.path.includes("\\") ? "\\" : "/";
  const facts = [
    [t("Album"), song.album],
    [t("Year"), song.year],
    [t("Genre"), song.genre],
    [t("Charter"), song.charter],
    [t("Length"), songLength(song.lengthMs)],
    [t("Size"), formatSize(song.bytes)],
  ].filter(([, value]) => value);
  const notes = [
    problem,
    !problem && !song.chart ? t("There's no chart yet. Open it as a project to generate one.") : "",
    isIncomplete(song) ? t("Some of its parts don't have all four difficulties.") : "",
    repeated ? t("Another song in the catalog has the same title and artist.") : "",
    song.ai ? t("Its chart was generated with Autochart.") : "",
  ].filter(Boolean);
  const parts = CATALOG_PARTS.filter((part) => song.parts?.[part]);
  return (
    <div className="detail" style={{ "--art-accent": tint }}>
      <div className="detail-project-head">
        <div className="detail-thumb"><SongCover song={cover} /></div>
        <div className="detail-head-copy">
          <div className="detail-title-row"><div className="detail-title">{song.title}</div></div>
          <div className="detail-artist">{song.artist || t("Unknown artist")}</div>
        </div>
      </div>
      <div className="detail-scroll">
        {parts.length > 0 && (
          <section>
            <h3 className="rail-label catalog-detail-label">{t("Charted parts")}</h3>
            <div className="catalog-detail-parts">
              {parts.map((part) => (
                <div key={part}>
                  {partIcon(part)}<span>{partLabel(part)}</span>
                  <PartSlotDots filled={filledSlots(song.parts[part])} single={part === "vocals"} />
                </div>
              ))}
            </div>
          </section>
        )}
        {notes.length > 0 && <section className="catalog-notes">{notes.map((note) => <p key={note}>{note}</p>)}</section>}
        <OfficialChartNote title={song.title} artist={song.artist} />
        <dl className="catalog-facts">
          {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          {folder && <div className="is-path"><dt>{t("Where it is")}</dt><dd>{[folder.path, song.rel].filter(Boolean).join(separator)}</dd></div>}
        </dl>
      </div>
      <div className="detail-actions">
        <button type="button" className="act fill" onClick={() => onOpen(song)} disabled={Boolean(opening) || Boolean(problem && !song.projectId)}>
          {opening === song.id ? <ProgressRing /> : <I.open />}
          <span>{opening === song.id ? t("Opening…") : song.projectId ? t("Open project") : t("Open as a project")}</span>
        </button>
        <button type="button" className="act slim ghost" onClick={() => onReveal(song)}><I.folder /> <span>{t("Show in folder")}</span></button>
        {!song.projectId && !problem && <p className="catalog-copy-note">{t("Only now is the song copied into Autochart. The files in your folder don't change.")}</p>}
      </div>
    </div>
  );
}

// The songs in the person's own folders. folderId: the one picked in the
// sidebar, or "" for all of them.
export default function Catalog({ folderId = "", onFolder, onImport, onCreated, theme }) {
  useLanguage();
  const { folders, songs, scan, opening } = useSyncExternalStore(subscribeSongCatalog, getSongCatalog);
  const [filters, setFilters] = useState(remembered.filters);
  const [sort, setSort] = useState(remembered.sort);
  const [overview, setOverview] = useState(remembered.overview);
  const [songId, setSongId] = useState(remembered.songId);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  // State, not a ref: the rows need it once it exists, which is after their first draw.
  const [scroller, setScroller] = useState(null);
  const mounted = useRef(false);
  remembered = { filters, sort, overview, songId };

  const fail = useCallback((problem) => {
    setMessage("");
    setError(problem?.message || String(problem));
  }, []);
  useEffect(() => {
    mounted.current = true;
    openSongCatalog().catch(fail);
    return () => { mounted.current = false; };
  }, [fail]);

  const folder = folders.find((item) => item.id === folderId) || null;
  const inFolder = useMemo(() => (songs || []).filter((song) => !folder || song.folderId === folder.id), [songs, folder?.id]);
  // Repeats count across every folder: that's where most of them are.
  const duplicates = useMemo(() => duplicateIds(songs || []), [songs]);
  const shown = useMemo(() => sortCatalog(filterCatalog(inFolder, filters, duplicates), sort), [inFolder, filters, duplicates, sort]);
  const genres = useMemo(() => catalogGenres(inFolder), [inFolder]);
  const selected = shown.find((song) => song.id === songId) || shown[0] || null;
  const filtering = Object.keys(NO_FILTERS).some((key) => filters[key] !== NO_FILTERS[key]);

  const changeFilters = (patch) => setFilters((current) => ({ ...current, ...patch }));
  useEffect(() => { scroller?.scrollTo({ top: 0 }); }, [folderId]);

  const run = async (action) => {
    setError("");
    setMessage("");
    try {
      return await action();
    } catch (problem) {
      if (mounted.current) fail(problem);
      return null;
    }
  };

  const handleAdd = () => run(async () => {
    const added = await addCatalogFolder();
    if (!added) return;
    onFolder(added.folder.id);
    if (added.replaced.length) {
      setMessage(tn(added.replaced.length, "This folder takes the place of {count} that was inside it.", "This folder takes the place of {count} that were inside it."));
    }
  });

  const handleRemove = () => run(async () => {
    const confirmed = await askConfirm({
      title: t("Remove “{name}” from My folders?", { name: folder.name }),
      body: t("Its songs leave the catalog. Nothing is deleted from your computer, and projects you made from them stay in the Library."),
      detail: folder.path,
      confirmLabel: t("Remove"),
    });
    if (!confirmed) return;
    await removeCatalogFolder(folder.id);
    onFolder("");
  });

  const openRef = useRef(null);
  openRef.current = (song) => {
    if (opening || (catalogSongProblem(song) && !song.projectId)) return;
    run(async () => {
      const { record, created } = await openCatalogProject(song);
      if (created) onCreated?.();
      // Whoever went to another page stays there; the song is in the Library.
      if (!mounted.current) return;
      onImport(await recordToImported(record));
    });
  };
  const handleOpen = useCallback((song) => openRef.current(song), []);

  const sortHeader = (by, label, className = "") => (
    <button type="button" className={`${className}${sort.by === by ? " is-on" : ""}`} title={t("Sort by {column}", { column: label })}
      aria-label={sort.by !== by ? label : sort.descending ? t("{column}, descending", { column: label }) : t("{column}, ascending", { column: label })}
      onClick={() => setSort((current) => ({ by, descending: current.by === by && !current.descending }))}>
      {label}{sort.by === by && <I.chev className={sort.descending ? "" : "is-up"} aria-hidden="true" />}
    </button>
  );

  const scanning = Boolean(scan);
  const partOptions = [
    { value: "", label: t("Any part") },
    ...CATALOG_PARTS.map((part) => ({ value: `with:${part}`, label: t("With {part}", { part: partLabel(part) }) })),
    ...CATALOG_PARTS.map((part) => ({ value: `without:${part}`, label: t("Without {part}", { part: partLabel(part) }) })),
  ];

  return (
    <div className="ac-body library-body">
      <div className="main">
        <div className="browser-bar">
          <div className="search">
            <I.search aria-hidden="true" />
            <input aria-label={t("Search the catalog")} placeholder={t("Search titles, artists, albums, charters")} value={filters.query}
              onChange={(event) => changeFilters({ query: event.target.value })} />
          </div>
          <FilterSelect label={t("Show")} idle="all" value={filters.show} onChange={(show) => changeFilters({ show })}
            options={["all", "projects", "no-chart", "incomplete", "duplicates", "problems", "ai"].map((show) => ({ value: show, label: showLabel(show) }))} />
          <FilterSelect label={t("Parts")} idle="" value={filters.part} onChange={(part) => changeFilters({ part })} options={partOptions} />
          {genres.length > 0 && (
            <FilterSelect label={t("Genre")} idle="" value={filters.genre} onChange={(genre) => changeFilters({ genre })}
              options={[{ value: "", label: t("Any genre") }, ...genres.map((genre) => ({ value: genre.name, label: `${genre.name} (${genre.count})` }))]} />
          )}
          {filtering && <button type="button" className="folder-link" onClick={() => setFilters(NO_FILTERS)}>{t("Clear filters")}</button>}
          <span className="statusbar-spacer" />
          <button type="button" className="btn-primary" onClick={handleAdd}><I.plus /> {t("Add folder")}</button>
        </div>

        {folders.length > 0 && (
          <div className="catalog-place">
            <div className="catalog-place-name">
              <b>{folder ? folder.name : t("All folders")}</b>
              <span title={folder?.path}>{folder ? folder.path : tn(folders.length, "{count} folder", "{count} folders")}</span>
            </div>
            <button type="button" className="folder-link" aria-expanded={overview} onClick={() => setOverview(!overview)}>{overview ? t("Hide overview") : t("Show overview")}</button>
            {folder && <button type="button" className="folder-link" onClick={() => run(() => revealInCatalog({ folder: folder.id }))}>{t("Open folder")}</button>}
            <button type="button" className="folder-link" disabled={scanning} onClick={() => run(() => scanCatalog(folderId))}>{t("Look for changes")}</button>
            {folder && <button type="button" className="folder-link" onClick={handleRemove}>{t("Remove")}</button>}
          </div>
        )}
        {folder?.missing && (
          <p className="catalog-missing" role="status">{t("This folder can't be found right now. If it's on another drive, connect it and look for changes. Its songs are listed as they last were.")}</p>
        )}

        <div className="listregion catalog-region" ref={setScroller}>
          {!songs ? null : !folders.length ? (
            <div className="empty-state">
              <span className="empty-ico"><I.folder /></span>
              <div className="empty-title">{t("Your songs, wherever they are")}</div>
              <div className="empty-sub">{t("Add a folder and Autochart lists the songs inside it and its subfolders. Nothing is copied: a song only takes space here once you open it as a project.")}</div>
              <button type="button" className="btn-primary" onClick={handleAdd}><I.plus /> {t("Add folder")}</button>
            </div>
          ) : !inFolder.length ? (
            <div className="empty-state">
              <span className="empty-ico">{scanning ? <ProgressRing /> : <I.search />}</span>
              <div className="empty-title">{scanning ? t("Looking for songs…") : t("No songs in here")}</div>
              <div className="empty-sub">{scanning
                ? t("The first time in a big folder can take a few minutes. After that, only what changed is read.")
                : t("Autochart looks for Clone Hero and YARG songs, .sng files, Rock Band files and audio files.")}</div>
            </div>
          ) : (
            <div className="catalog-content">
              {overview && <Overview songs={inFolder} duplicates={duplicates} filters={filters} onFilter={changeFilters} />}
              {!shown.length ? (
                <div className="empty-state">
                  <span className="empty-ico"><I.search /></span>
                  <div className="empty-title">{t("No songs match")}</div>
                  <button type="button" className="btn-quiet" onClick={() => setFilters(NO_FILTERS)}>{t("Clear filters")}</button>
                </div>
              ) : (
                <div className="catalog-list">
                  <div className="catalog-cols">
                    <span />
                    <span className="catalog-cols-pair">{sortHeader("title", t("Title"))}{sortHeader("artist", t("Artist"))}</span>
                    {sortHeader("album", t("Album"))}
                    <span>{t("Parts")}</span>
                    {sortHeader("year", t("Year"), "num")}
                    {sortHeader("length", t("Length"), "num")}
                  </div>
                  <SongRows songs={shown} scroller={scroller} selectedId={selected?.id} onSelect={setSongId} onOpen={handleOpen} />
                </div>
              )}
            </div>
          )}
        </div>

        <div className="statusbar">
          <span className="status-chunk">
            {filtering
              ? t("{shown} of {total} songs", { shown: numbers(shown.length), total: numbers(inFolder.length) })
              : tn(inFolder.length, "{count} song", "{count} songs")}
          </span>
          {scanning && (
            <>
              <span className="status-chunk catalog-scan" role="status">
                <ProgressRing /> {t("Reading {folder}: {count} found", { folder: folders.find((item) => item.id === scan.folderId)?.name || "", count: numbers(scan.songs) })}
              </span>
              <button type="button" className="folder-link" onClick={() => run(stopCatalogScan)}>{t("Stop")}</button>
            </>
          )}
          <span className="statusbar-spacer" />
          {(error || message) && <span className={"status-msg" + (error ? " err" : "")} role={error ? "alert" : "status"}>{error || message}</span>}
        </div>
      </div>
      {selected && (
        <CatalogDetail key={selected.id} song={selected} folder={folders.find((item) => item.id === selected.folderId)} repeated={duplicates.has(selected.id)}
          opening={opening} theme={theme} onOpen={handleOpen} onReveal={(song) => run(() => revealInCatalog({ song: song.id }))} />
      )}
    </div>
  );
}
