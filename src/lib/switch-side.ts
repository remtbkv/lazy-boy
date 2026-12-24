/** The colors of one side of a two-way switch (Home's Songs | Artists, Subtract's Base | Subtract):
 *  the selected side is the light ink with dark text (Rem, Dec 24, 2026). Each switch keeps its own
 *  sizes. */
export const switchSide = (selected: boolean) =>
  selected ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground";
