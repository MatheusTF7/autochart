import { useEffect, useState } from "react";
import { gameCoverHue } from "../lib/gameCatalog.js";
import { gameCoverUrl } from "../services/gameCatalog.js";

// Drawn from the game's letters: "GH" over what tells it apart, "WT".
function DrawnCover({ game }) {
  const [head, ...rest] = game.short.split(" ");
  const tail = rest.join(" ");
  const size = (text, most) => Math.min(most, 124 / Math.max(1, text.length));
  const hue = gameCoverHue(game);
  return (
    <svg className="game-cover-drawn" viewBox="0 0 100 100" aria-hidden="true">
      <rect width="100" height="100" fill={`hsl(${hue} 52% 26%)`} />
      <path d="M0 100L100 38V100Z" fill={`hsl(${hue} 56% 34%)`} />
      <text x="50" y={tail ? 34 : 51} fontSize={size(head, tail ? 40 : 56)} textAnchor="middle" dominantBaseline="central" fill="#fff">{head}</text>
      {tail && <text x="50" y="71" fontSize={size(tail, 40)} textAnchor="middle" dominantBaseline="central" fill={`hsl(${hue} 90% 84%)`}>{tail}</text>}
    </svg>
  );
}

// The song's cover, else its game's, else one drawn from the game's letters.
// An image that doesn't load gives way to the next.
export default function GameCover({ song = null, game }) {
  const arts = [song?.art, game.art].filter(Boolean);
  const wanted = JSON.stringify(arts);
  const [image, setImage] = useState({ wanted: "", index: 0, url: "" });
  const index = image.wanted === wanted ? image.index : 0;
  useEffect(() => {
    if (index >= arts.length) return undefined;
    let current = true;
    gameCoverUrl(arts[index]).catch(() => "").then((url) => {
      if (current) setImage({ wanted, index: url ? index : index + 1, url });
    });
    return () => { current = false; };
  }, [wanted, index]);
  const url = image.wanted === wanted && index < arts.length ? image.url : "";
  return (
    <span className="game-cover">
      {url
        ? <img src={url} alt="" draggable={false} decoding="async" onError={() => setImage({ wanted, index: index + 1, url: "" })} />
        : <DrawnCover game={game} />}
    </span>
  );
}
