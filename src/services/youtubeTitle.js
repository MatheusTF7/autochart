// A song's artist and title from a YouTube video's: a first guess for the
// import list, where both can be changed. YouTube's own music data, when a
// video has it, wins over its title.

// What a title says about the video rather than the song. A live or acoustic
// take is another recording, so those words stay.
const NOISE = "official|oficial|video ?clip|videoclip|clipe|video|vídeo|audio|áudio|lyrics?|letra|legendado|tradu[cç][aã]o|visuali[sz]er|hd|hq|4k|uhd|remaster(?:ed|izado)?|m/?v|no copyright(?: music)?|copyright free|free download|full song";
const NOISE_GROUP = new RegExp(`\\s*[([【][^)\\]】]*(?<![\\p{L}\\p{N}])(?:${NOISE})(?![\\p{L}\\p{N}])[^)\\]】]*[)\\]】]`, "giu");
const NOISE_TAIL = new RegExp(`\\s*[|•]\\s*[^|•]*(?<![\\p{L}\\p{N}])(?:${NOISE})(?![\\p{L}\\p{N}])[^|•]*$`, "iu");
const LIVE = /(?<![\p{L}\p{N}])(?:live|ao vivo|en vivo|en directo|acoustic|ac[uú]stic[oa]|unplugged)(?![\p{L}\p{N}])/iu;

const tidy = (text) => String(text || "").replace(/\s+/g, " ").trim();
const plain = (text) => tidy(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

export function cleanVideoTitle(title) {
  const bare = tidy(title)
    .replace(NOISE_GROUP, (group) => {
      const live = group.match(LIVE);
      return live ? ` (${live[0]})` : "";
    })
    .replace(NOISE_TAIL, "");
  return tidy(bare) || tidy(title);
}

// The channel as an artist: "Artist - Topic" (YouTube's own uploads) and
// "ArtistVEVO" are the artist's.
function channelArtist(channel) {
  return tidy(tidy(channel).replace(/\s+-\s+(?:topic|tema|tópico)$/i, "").replace(/\s*vevo$/i, ""));
}

export function guessSong({ title = "", channel = "", track = "", artist = "" } = {}) {
  if (tidy(track) && tidy(artist)) return { artist: tidy(artist), title: tidy(track) };
  const owner = channelArtist(channel);
  const cleaned = cleanVideoTitle(title);
  if (/\s-\s(?:topic|tema|tópico)$/i.test(tidy(channel))) return { artist: owner, title: cleaned };
  const split = cleaned.match(/^(.+?)\s+[-–—~]\s*(.+)$/) || cleaned.match(/^(.+?)\s*[-–—~]\s+(.+)$/);
  if (!split) return { artist: owner, title: cleaned };
  const [left, right] = [tidy(split[1]), tidy(split[2])];
  // "Song - Artist" on the artist's own channel.
  return owner && plain(right) === plain(owner) ? { artist: right, title: left } : { artist: left, title: right };
}
