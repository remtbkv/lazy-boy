// Subtract: the Base | Subtract switch, the answer, and saving it. The friends compare has its own
// module.
import { copyOf } from "./core";

export const compare = copyOf({
  CP1: "Base",
  CP2: "Subtract",
  // The pick's badge, and what a screen reader says for it (CP1 for the base).
  CP3: "B",
  CP4: "S{n}",
  CP5: "Subtract {n}",
  CP6: "{only} only in “{name}” · {shared} shared",
  CP7: "Every song is already in the playlists you subtracted.",
  CP8: "Save {n} songs",
  // The saved playlist's name.
  CP9: "{base} minus {others}",
  CP10: "Saved {count} songs to “{name}”",
  CP11: "Pick at least one playlist to subtract.",
  CP12: "Pick at most {n} playlists to subtract.",
  CP13: "Nothing to save.",
  CP14: "A save of this comparison is already running.",
});
