import { setTheme, useTheme } from "../lib/theme";

const SUN =
  "M12 16.25a4.25 4.25 0 1 0 0-8.5 4.25 4.25 0 0 0 0 8.5z M12 2.75v2 M12 19.25v2 M2.75 12h2 M19.25 12h2 M5.45 5.45l1.4 1.4 M17.15 17.15l1.4 1.4 M5.45 18.55l1.4-1.4 M17.15 6.85l1.4-1.4";
const MOON = "M20 14.4A8.25 8.25 0 0 1 9.6 4a8.25 8.25 0 1 0 10.4 10.4z";

/** The header's light/dark switch. It shows, and names, the theme you would switch TO. */
export function ThemeToggle() {
  const other = useTheme() === "dark" ? "light" : "dark";
  const label = other === "dark" ? "Switch to dark mode" : "Switch to light mode";
  return (
    <button
      type="button"
      className="app-header__theme"
      aria-label={label}
      title={label}
      onClick={() => setTheme(other)}
    >
      <svg
        viewBox="0 0 24 24"
        width="22"
        height="22"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d={other === "dark" ? MOON : SUN} />
      </svg>
    </button>
  );
}
