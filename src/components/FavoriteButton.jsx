import { t } from "../i18n/index.js";
import { I } from "../icons.jsx";

// A song's star. Without one, `icon` shows an empty star instead of words.
export default function FavoriteButton({ song, onToggleFavorite, className = "", icon = false }) {
  const label = song.fav ? t("Remove {title} from favorites", { title: song.title }) : t("Add {title} to favorites", { title: song.title });
  return (
    <button
      type="button"
      className={`favorite-toggle${song.fav || icon ? "" : " favorite-add"}${className ? ` ${className}` : ""}`}
      onClick={(event) => {
        event.stopPropagation();
        onToggleFavorite(song.id);
      }}
      aria-label={label}
      aria-pressed={Boolean(song.fav)}
      title={label}
    >
      {song.fav ? <I.star aria-hidden="true" /> : icon ? <I.starOutline aria-hidden="true" /> : t("Add to favorites")}
    </button>
  );
}
