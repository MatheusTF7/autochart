// Every song file in songs/ and image in covers/, found by Vite when it builds:
// a new file needs no line here. Loaded on demand (src/services/gameCatalog.js),
// so the catalog takes nothing from the app's start.
import games from "./games.json";

const songs = import.meta.glob("./songs/*.json", { eager: true, import: "default" });
const images = import.meta.glob("./covers/*.{png,jpg,webp,avif}", { eager: true, query: "?url", import: "default" });
const covers = Object.fromEntries(Object.entries(images).map(([path, url]) => [path.split("/").pop(), url]));

export default { games, files: Object.entries(songs).map(([path, file]) => ({ ...file, name: path.split("/").pop() })), covers };
