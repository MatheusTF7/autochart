// Every song file in songs/, found by Vite when it builds: a new file needs no
// line here. Loaded on demand (src/services/gameCatalog.js), so the catalog
// takes nothing from the app's start.
import games from "./games.json";

const songs = import.meta.glob("./songs/*.json", { eager: true, import: "default" });

export default { games, files: Object.values(songs) };
