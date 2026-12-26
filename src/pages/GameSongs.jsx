import { createContext, memo, useCallback, useContext, useEffect, useMemo, useState } from "react";
import FavoriteButton from "../components/FavoriteButton.jsx";
import GameCover from "../components/GameCover.jsx";
import GameDataSheet from "../components/GameDataSheet.jsx";
import ProgressRing from "../components/ProgressRing.jsx";
import { difficultyNames, gamePartIcon, gamePartLabel, gameSetLabel, recordingLabel } from "../data/gameParts.js";
import { currentLanguage, t, tn, useLanguage } from "../i18n/index.js";
import { I } from "../icons.jsx";
import { sortCatalog } from "../lib/catalog.js";
import { GAME_PARTS, GAME_SETS, NO_GAME_FILTERS, coverGame, filterGameSongs, gameCatalogProgress } from "../lib/gameCatalog.js";
import { canEditGameCatalog, toggleGameFavorite, useGameCatalog } from "../services/gameCatalog.js";
import { FilterSelect, Meter, SongRows } from "./Catalog.jsx";
import { PartIcon, PartSlotDots } from "./generate/parts.jsx";

const numbers = (value) => Number(value).toLocaleString(currentLanguage());
const dots = (letters) => ({ easy: letters.includes("E"), medium: letters.includes("M"), hard: letters.includes("H"), expert: letters.includes("X") });
const partsOf = (parts) => GAME_PARTS.filter((part) => parts[part]);
const gameNames = (song) => [...new Set(song.appearances.map((item) => item.gameTitle))].join(", ");

// The page unmounts whenever another one opens; coming back finds it as it was.
let remembered = { filters: NO_GAME_FILTERS, sort: { by: "title", descending: false }, overview: true, songId: "" };

function gameCount(game) {
  if (game.state === "none") return t("Not yet");
  if (game.state === "complete" || game.total == null) return numbers(game.count);
  return t("{count} of {total}", { count: numbers(game.count), total: numbers(game.total) });
}

// Some of its songs are in, but no source says how many there are in all.
const unknownTotal = (game) => game.count > 0 && game.total == null;

// Every game, with how much of it is filled in. Each line filters the list.
function Progress({ catalog, filters, onFilter }) {
  return (
    <section className="catalog-overview" aria-label={t("Overview")}>
      <div className="catalog-cards">
        {catalog.series.map((series) => (
          <div className="catalog-card" key={series.id}>
            <h3>{series.title}</h3>
            <div className="games-progress">
              {catalog.games.filter((game) => game.series === series.id).map((game) => (
                <div className="catalog-line" key={game.id}>
                  <button type="button" className={game.state === "none" ? "is-empty" : ""} aria-pressed={filters.game === game.id}
                    title={unknownTotal(game) ? t("{count} so far, total unknown", { count: numbers(game.count) }) : undefined}
                    onClick={() => onFilter({ series: "", game: filters.game === game.id ? "" : game.id })}>
                    <span className="catalog-line-name" title={`${game.title} (${game.year})`}>{game.title}</span>
                    {unknownTotal(game) ? <span className="catalog-meter is-unknown" aria-hidden="true" /> : <Meter part={game.count} total={game.total} />}
                    <b>{gameCount(game)}</b>
                  </button>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

// What every row needs besides its song: the games and filters its cover
// depends on, and what its star does.
const RowContext = createContext(null);

const GameSongRow = memo(function GameSongRow({ song, top, selected, onSelect }) {
  useLanguage();
  const { games: byId, filters, onFavorite } = useContext(RowContext);
  const games = gameNames(song);
  return (
    <div className={"row catalog-row" + (selected ? " sel" : "")} style={{ top, height: 56 }}>
      <button type="button" className="catalog-row-select" aria-pressed={selected}
        aria-label={t("{title} by {artist}", { title: song.title, artist: song.artist })} onClick={() => onSelect(song.id)}>
        <span className="catalog-thumb"><GameCover song={song} game={byId.get(coverGame(song, filters))} /></span>
        <span className="catalog-cell">
          <span className="rt-title"><span className="ttl">{song.title}</span></span>
          <span className="rt-sub">{song.artist}</span>
        </span>
        <span className="rcol" title={games}>{games}</span>
        <span className="catalog-parts">
          {partsOf(song.parts).map((part) => (
            <span key={part} title={gamePartLabel(part)}><PartIcon part={gamePartIcon(part)} /><PartSlotDots filled={dots(song.parts[part])} /></span>
          ))}
        </span>
        <span className="rcol num">{song.year}</span>
        <span />
      </button>
      {onFavorite && <FavoriteButton song={song} onToggleFavorite={onFavorite} className="games-fav" icon />}
    </div>
  );
});

function GameSongDetail({ song, game, onEdit, onFavorite }) {
  useLanguage();
  return (
    <div className="detail">
      <div className="detail-project-head">
        <div className="detail-thumb"><GameCover song={song} game={game} /></div>
        <div className="detail-head-copy">
          <div className="detail-title-row"><div className="detail-title">{song.title}</div>{onFavorite && <FavoriteButton song={song} onToggleFavorite={onFavorite} icon />}</div>
          <div className="detail-artist">{song.year ? `${song.artist} · ${song.year}` : song.artist}</div>
        </div>
      </div>
      <div className="detail-scroll">
        {song.note && <section className="catalog-notes"><p>{song.note}</p></section>}
        <section>
          <h3 className="rail-label catalog-detail-label">{t("Official charts")}</h3>
          {song.appearances.map((item, index) => (
            <div className="games-card" key={index}>
              <h4>{item.gameTitle} <span>({item.gameYear})</span></h4>
              <dl className="catalog-facts">
                {partsOf(item.parts).map((part) => <div key={part}><dt>{gamePartLabel(part)}</dt><dd>{difficultyNames(item.parts[part])}</dd></div>)}
                {[
                  [t("From"), item.tier ? `${gameSetLabel(item.set)} · ${item.tier}` : gameSetLabel(item.set)],
                  [t("Charter"), item.charter],
                  [t("Album"), song.edit?.album || item.album],
                  [t("Recording"), recordingLabel(item)],
                  [item.everyPlatform ? t("Platforms") : t("Only on"), item.platforms.join(", ")],
                  [t("Note"), item.note],
                ].filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
              </dl>
            </div>
          ))}
        </section>
      </div>
      {onEdit && (
        <div className="detail-actions">
          <button type="button" className="act slim ghost" onClick={onEdit}><I.pencil /> <span>{t("Edit song")}</span></button>
        </div>
      )}
    </div>
  );
}

// Every song charted in the Guitar Hero and Rock Band games, to see whether a
// song already has an official chart. Facts only: nothing here downloads one.
export default function GameSongs() {
  useLanguage();
  const [error, setError] = useState("");
  const catalog = useGameCatalog(useCallback((problem) => setError(problem?.message || String(problem)), []));
  const [filters, setFilters] = useState(remembered.filters);
  const [sort, setSort] = useState(remembered.sort);
  const [overview, setOverview] = useState(remembered.overview);
  const [songId, setSongId] = useState(remembered.songId);
  const [editing, setEditing] = useState(null);
  // State, not a ref: the rows need it once it exists, which is after their first draw.
  const [scroller, setScroller] = useState(null);
  remembered = { filters, sort, overview, songId };

  const shown = useMemo(() => (catalog ? sortCatalog(filterGameSongs(catalog.songs, filters), sort) : []), [catalog, filters, sort]);
  useEffect(() => { scroller?.scrollTo({ top: 0 }); }, [filters]);
  const onFavorite = useMemo(() => (canEditGameCatalog() ? (id) => {
    setError("");
    toggleGameFavorite(id).catch(() => setError(t("Could not update the favorite.")));
  } : null), []);
  const covers = useMemo(() => ({ games: new Map((catalog?.games || []).map((item) => [item.id, item])), filters, onFavorite }), [catalog, filters, onFavorite]);
  if (!catalog) {
    return (
      <div className="ac-body library-body"><div className="main"><div className="empty-state">
        {error ? <div className="empty-title" role="alert">{error}</div> : <span className="empty-ico"><ProgressRing /></span>}
      </div></div></div>
    );
  }

  const progress = gameCatalogProgress(catalog.games);
  const game = catalog.games.find((item) => item.id === filters.game) || null;
  const selected = shown.find((song) => song.id === songId) || shown[0] || null;
  const filtering = Object.keys(NO_GAME_FILTERS).some((key) => filters[key] !== NO_GAME_FILTERS[key]);
  const changeFilters = (patch) => setFilters((current) => ({ ...current, ...patch }));
  const usedParts = GAME_PARTS.filter((part) => part === filters.part || catalog.songs.some((song) => song.parts[part]));
  const sortHeader = (by, label, className = "") => (
    <button type="button" className={`${className}${sort.by === by ? " is-on" : ""}`} title={t("Sort by {column}", { column: label })}
      aria-label={sort.by !== by ? label : sort.descending ? t("{column}, descending", { column: label }) : t("{column}, ascending", { column: label })}
      onClick={() => setSort((current) => ({ by, descending: current.by === by && !current.descending }))}>
      {label}{sort.by === by && <I.chev className={sort.descending ? "" : "is-up"} aria-hidden="true" />}
    </button>
  );

  return (
    <div className="ac-body library-body">
      <div className="main">
        <div className="browser-bar">
          <div className="search">
            <I.search aria-hidden="true" />
            <input aria-label={t("Search the games' songs")} placeholder={t("Search titles, artists, games")} value={filters.query}
              onChange={(event) => changeFilters({ query: event.target.value })} />
          </div>
          <FilterSelect label={t("Series")} idle="" value={filters.series} onChange={(series) => changeFilters({ series, game: "" })}
            options={[{ value: "", label: t("Both series") }, ...catalog.series.map((series) => ({ value: series.id, label: series.title }))]} />
          <FilterSelect label={t("Game")} idle="" value={filters.game} onChange={(id) => changeFilters({ game: id })}
            options={[{ value: "", label: t("Any game") }, ...catalog.games.filter((item) => !filters.series || item.series === filters.series)
              .map((item) => ({ value: item.id, label: `${item.title} (${gameCount(item)})` }))]} />
          <FilterSelect label={t("Parts")} idle="" value={filters.part} onChange={(part) => changeFilters({ part })}
            options={[{ value: "", label: t("Any part") }, ...usedParts.map((part) => ({ value: part, label: t("With {part}", { part: gamePartLabel(part) }) }))]} />
          <FilterSelect label={t("From")} idle="" value={filters.set} onChange={(set) => changeFilters({ set })}
            options={[{ value: "", label: t("Anywhere in the game") }, ...GAME_SETS.map((set) => ({ value: set, label: gameSetLabel(set) }))]} />
          {onFavorite && (
            <button type="button" className={"btn-quiet games-favorites" + (filters.favorites ? " is-on" : "")} aria-pressed={filters.favorites}
              onClick={() => changeFilters({ favorites: !filters.favorites })}>
              {filters.favorites ? <I.star aria-hidden="true" /> : <I.starOutline aria-hidden="true" />} {t("Favorites")}
            </button>
          )}
          {filtering && <button type="button" className="folder-link" onClick={() => setFilters(NO_GAME_FILTERS)}>{t("Clear filters")}</button>}
        </div>

        <div className="catalog-place">
          {game && <span className="catalog-thumb"><GameCover game={game} /></span>}
          <div className="catalog-place-name">
            <b>{game ? game.title : t("Songs in the Guitar Hero and Rock Band games")}</b>
            {game && <span>{[game.year, game.charter, game.frets && t("{count} frets", { count: game.frets }), game.platforms.join(", ")].filter(Boolean).join(" · ")}</span>}
          </div>
          {game && canEditGameCatalog() && <button type="button" className="folder-link" onClick={() => setEditing({ kind: "game", item: game })}>{t("Edit game")}</button>}
          <button type="button" className="folder-link" aria-expanded={overview} onClick={() => setOverview(!overview)}>{overview ? t("Hide overview") : t("Show overview")}</button>
        </div>

        {catalog.unknownFiles.length > 0 && (
          <div className="games-unknown" role="alert">
            {t("These files name a game that isn't in games.json, so their songs aren't shown: {files}. Correct \"game\" in each one.", { files: catalog.unknownFiles.map((file) => `${file.name} ("${file.game}")`).join(", ") })}
          </div>
        )}

        <div className="listregion catalog-region" ref={setScroller}>
          <div className="catalog-content">
            {overview && <Progress catalog={catalog} filters={filters} onFilter={changeFilters} />}
            {!shown.length ? (
              <div className="empty-state">
                <span className="empty-ico"><I.search /></span>
                <div className="empty-title">{filters.favorites && !catalog.songs.some((song) => song.fav) ? t("You haven't starred any songs yet.") : game?.state === "none" ? t("This game isn't filled in yet") : t("No songs match")}</div>
                {!filters.favorites && progress.complete < progress.games && (
                  <div className="empty-sub">{t("The catalog is complete for {complete} of {total} games so far. A song that isn't here may still be in one of the others.", { complete: numbers(progress.complete), total: numbers(progress.games) })}</div>
                )}
                <button type="button" className="btn-quiet" onClick={() => setFilters(NO_GAME_FILTERS)}>{t("Clear filters")}</button>
              </div>
            ) : (
              <div className="catalog-list games-list">
                <div className="catalog-cols">
                  <span />
                  <span className="catalog-cols-pair">{sortHeader("title", t("Title"))}{sortHeader("artist", t("Artist"))}</span>
                  <span>{t("Games")}</span>
                  <span>{t("Parts")}</span>
                  {sortHeader("year", t("Year"), "num")}
                  <span />
                </div>
                <RowContext.Provider value={covers}>
                  <SongRows songs={shown} scroller={scroller} selectedId={selected?.id} onSelect={setSongId} Row={GameSongRow} />
                </RowContext.Provider>
              </div>
            )}
          </div>
        </div>

        <div className="statusbar">
          <span className="status-chunk">
            {filtering
              ? t("{shown} of {total} songs", { shown: numbers(shown.length), total: numbers(catalog.songs.length) })
              : tn(catalog.songs.length, "{count} song", "{count} songs")}
          </span>
          <span className="status-chunk">{t("{complete} of {total} games complete", { complete: numbers(progress.complete), total: numbers(progress.games) })}</span>
          <span className="statusbar-spacer" />
          {error && <span className="status-msg err" role="alert">{error}</span>}
        </div>
      </div>
      {selected && (
        <GameSongDetail key={selected.id} song={selected} game={covers.games.get(coverGame(selected, filters))}
          onFavorite={onFavorite} onEdit={canEditGameCatalog() ? () => setEditing({ kind: "song", item: selected }) : null} />
      )}
      {editing && <GameDataSheet {...editing} onClose={() => setEditing(null)} />}
    </div>
  );
}
