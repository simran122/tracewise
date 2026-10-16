import { Store } from "./store.js";

export const THEME_CHOICES = ["system", "light", "dark"] as const;
export type ThemeChoice = (typeof THEME_CHOICES)[number];

const STORAGE_KEY = "debug-agent.theme";

const isThemeChoice = (value: unknown): value is ThemeChoice =>
  typeof value === "string" && (THEME_CHOICES as readonly string[]).includes(value);

const readSaved = (): ThemeChoice => {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return isThemeChoice(saved) ? saved : "system";
  } catch {
    return "system";
  }
};

/** System follows the OS through CSS; Light/Dark set `data-theme` on <html>. */
const apply = (choice: ThemeChoice): void => {
  if (choice === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset["theme"] = choice;
};

export const themeStore = new Store<ThemeChoice>(readSaved());
apply(themeStore.get());

export const setTheme = (choice: ThemeChoice): void => {
  themeStore.set(choice);
  apply(choice);
  try {
    localStorage.setItem(STORAGE_KEY, choice);
  } catch {
    // Storage blocked: the choice still applies for this session.
  }
};
