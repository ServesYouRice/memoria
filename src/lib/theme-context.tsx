/**
 * Theme Context for Dark Mode
 *
 * ENHANCED: Issue #42 - Dark mode support
 *
 * Provides theme mode state and toggle functionality.
 * Persists user preference in localStorage (via MUI's colour-scheme storage).
 *
 * Colours come from CSS variables selected by `data-theme`, which an inline
 * script stamps before first paint, so the server markup is correct in both
 * modes and nothing has to re-render to change colour.
 */

"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
} from "react";
import { type PaletteMode } from "@mui/material";
import {
  ThemeProvider as MuiThemeProvider,
  useColorScheme,
} from "@mui/material/styles";
import { createAppTheme } from "./theme";
import { DEFAULT_THEME_MODE, THEME_STORAGE_KEY } from "./theme-preference";

interface ThemeContextType {
  mode: PaletteMode;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextType>({
  mode: DEFAULT_THEME_MODE,
  toggleTheme: () => {},
});

const neverChanges = () => () => {};

/** False on the server and while React takes over its HTML, true after that. */
function useHydrated() {
  return useSyncExternalStore(
    neverChanges,
    () => true,
    () => false,
  );
}

/**
 * The provider knows the mode from the first render in the browser; the server
 * does not. So each reader starts from the server's default and corrects itself
 * once it is hydrated.
 */
export function useThemeMode() {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useThemeMode must be used within ThemeModeProvider");
  }
  const hydrated = useHydrated();
  return hydrated ? context : { ...context, mode: DEFAULT_THEME_MODE };
}

interface ThemeModeProviderProps {
  children: React.ReactNode;
}

/**
 * Must sit inside MUI's `ThemeProvider` (CSS-variables theme). MUI owns the
 * mode state, its storage and the `data-theme` attribute; this provider only
 * exposes the resolved light/dark mode and a toggle that stores an explicit
 * choice. Without a stored choice the system preference is followed.
 */
export function ThemeModeProvider({ children }: ThemeModeProviderProps) {
  const { mode: storedMode, systemMode, setMode } = useColorScheme();
  const mode: PaletteMode =
    (storedMode === "system" ? systemMode : storedMode) ?? DEFAULT_THEME_MODE;

  const toggleTheme = useCallback(() => {
    setMode(mode === "light" ? "dark" : "light");
  }, [mode, setMode]);

  const value = useMemo(() => ({ mode, toggleTheme }), [mode, toggleTheme]);

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

// Built once: both colour schemes live in CSS variables, so a mode switch
// changes only the `data-theme` attribute, never the rendered class names.
const appTheme = createAppTheme();

/**
 * MUI theme (both schemes) plus the app's light/dark mode context.
 *
 * `noSsr`: without it MUI reports the mode in a second render, right after the
 * first. A context that changes above a part of the page still streaming in
 * makes React drop the server's HTML for that part and render it again, so for
 * a moment every field there was in the document twice (IMP-119).
 */
export function AppThemeProvider({ children }: ThemeModeProviderProps) {
  return (
    <MuiThemeProvider
      theme={appTheme}
      modeStorageKey={THEME_STORAGE_KEY}
      defaultMode="system"
      noSsr
    >
      <ThemeModeProvider>{children}</ThemeModeProvider>
    </MuiThemeProvider>
  );
}
