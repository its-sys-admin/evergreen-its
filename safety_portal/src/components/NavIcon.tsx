import type { HomeNav } from "../pages/HomePage";

/**
 * One line icon per Home destination: 24px grid, 1.75 stroke, drawn in the current text
 * colour so it follows the theme. Always decorative — the card's title is its name — so
 * every icon is aria-hidden.
 */
const PATHS: Record<HomeNav, string> = {
  // clipboard, being filled in
  fill: "M9 3.5h6v3.5H9z M9 5H5.5v15.5h13V5H15 M8.75 12h6.5 M8.75 16h3.5",
  // folder, with something coming out of it
  request: "M3.5 5.5h6l2 2.5h9v11.5h-17z M12 11v5.5 M9.5 14l2.5 2.5 2.5-2.5",
  "fieldops-tasks":
    "M3.75 6 5.25 7.5 8 4.75 M3.75 12l1.5 1.5L8 10.75 M3.75 18l1.5 1.5L8 16.75 M12 6.25h8.5 M12 12.25h8.5 M12 18.25h8.5",
  // a pin on the ground
  "fieldops-site-tasks":
    "M12 17.25c3.4-3.7 5.25-6.4 5.25-8.75a5.25 5.25 0 0 0-10.5 0c0 2.35 1.85 5.05 5.25 8.75z M12 10.25a1.9 1.9 0 1 0 0-3.8 1.9 1.9 0 0 0 0 3.8z M5 20.5h14",
  // a module table on its post
  "fieldops-jobs":
    "M7.5 4.5h13.75l-4.5 10.5H3z M5.25 9.75H19 M12.1 4.5 7.6 15 M16.7 4.5 12.2 15 M10 15v5.5 M6.5 20.5h7",
  // excavator
  "fieldops-equipment":
    "M4.25 16.5h8.5a2 2 0 0 1 0 4h-8.5a2 2 0 0 1 0-4z M4.75 16.5V10h4.5l2.5 3.25v3.25 M9.75 10.75 14.25 4.5l5.5 5.25 M19.75 9.75l1.25 4-4 .5z",
  "fieldops-personnel":
    "M9 11.25a3.25 3.25 0 1 0 0-6.5 3.25 3.25 0 0 0 0 6.5z M2.75 19.5c0-3.1 2.7-5.25 6.25-5.25s6.25 2.15 6.25 5.25 M15.5 5a3.1 3.1 0 0 1 0 6 M18 14.6c2 .75 3.25 2.5 3.25 4.9",
  // an itemised order
  "po-builder": "M5.5 3.5h13v17L16.3 19l-2.15 1.5L12 19l-2.15 1.5L7.7 19l-2.2 1.5z M9 8h6 M9 11.5h6 M9 15h3",
  // a contract, signed
  "subcontract-builder":
    "M5.5 3.5h9L19 8v12.5H5.5z M14.5 3.5V8H19 M8.75 11.75h6.5 M8.75 17c1-1.75 1.85-1.75 2.35-.2s1.5 1.4 4.15-.1",
  "fieldops-inspections":
    "M12 3.25 19 5.75v5.5c0 4.4-2.85 7.7-7 9.5-4.15-1.8-7-5.1-7-9.5v-5.5z M8.75 11.9l2.3 2.3 4.2-4.4",
  // stacked on a pallet
  "materials-catalog":
    "M8 4h8v5.75H8z M3.75 9.75H12v5.75H3.75z M12 9.75h8.25v5.75H12z M2.75 18h18.5 M5.5 18v2.5 M12 18v2.5 M18.5 18v2.5",
  // delivery truck
  "po-vendors":
    "M2.75 6h11v10.5h-1.5 M13.75 9.5h3.9l3.6 3.75v3.25H20 M8 16.5h4.25 M2.75 6v10.5H4 M6 18.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M16.25 18.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M18.25 16.5H20",
  // hard hat
  subcontractors: "M4.25 15.5a7.75 7.75 0 0 1 15.5 0 M2.75 15.5h18.5v3H2.75z M9.75 8V5h4.5v3 M9.75 8v4 M14.25 8v4",
  "po-config": "M3.5 7h10 M17.5 7h3 M15.5 5v4 M3.5 12h3 M10.5 12h10 M8.5 10v4 M3.5 17h8 M15.5 17h5 M13.5 15v4",
  forms: "M4 4h16v16H4z M4 8.75h16 M7.75 12.5h3.5 M7.75 16h3.5 M14.75 12.25h1.75V14h-1.75z M14.75 15.5h1.75v1.75h-1.75z",
  accounts: "M7.75 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M11.75 12h9.5 M18.25 12v3.75 M15 12v2.5",
};

export function NavIcon({ name }: { name: HomeNav }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="26"
      height="26"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
