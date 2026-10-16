import { Store } from "../../shared/lib/store.js";

export type Overlay = "none" | "palette" | "shortcuts";

/** Which keyboard overlay is open (command palette or the shortcuts list). */
export const overlay = new Store<Overlay>("none");

export const openOverlay = (next: Overlay): void => {
  overlay.set(next);
};

export const closeOverlay = (): void => {
  overlay.set("none");
};
