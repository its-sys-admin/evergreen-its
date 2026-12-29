"""The portal's two themes stay complete, legible and in one file.

`safety_portal/src/styles/tokens.css` holds every colour the portal uses, as ROLES
(`--c-card`, `--c-brand`) with one value for the light theme and one for the dark. Three things
can quietly break that, and none of them shows up in a type check or a jsdom render:

1. A raw colour in a component rule. It looks right in the theme its author had open and wrong in
   the other one: white boxes at night, or black text on green-black.
2. A role defined in one theme only. The other theme silently inherits the wrong value.
3. A palette edit that drops a text or control pair below WCAG AA. Nobody sees the number change.

This lives in Python, not vitest, because Vite hands back an empty module for a CSS file under
test (the same reason `test_portal_css_classes.py` is Python).
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[1] / "safety_portal" / "src"
STYLES = SRC / "styles"
TOKENS = STYLES / "tokens.css"

_COMMENT = re.compile(r"/\*.*?\*/", re.DOTALL)
_DECL = re.compile(r"(--[a-z0-9-]+)\s*:\s*((?:url\(\"[^\"]*\"\)|[^;])+);")
_DARK = re.compile(r':root\[data-theme="dark"\]\s*\{(.*?)\n\s*\}', re.DOTALL)

# Hex, rgb()/hsl(), and the two keywords that are almost always a theme bug.
_RAW_COLOUR = re.compile(
    r"#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(|(?<=[\s:,(])(?:white|black)(?=[\s;,)])"
)

# The wordmark's drop shadow sits on the header field, which is identical in both themes.
_RAW_COLOUR_ALLOWED = {"filter: drop-shadow(0 1px 1px rgba(0, 0, 0, 0.35));"}

# Roles that only one theme needs would go here, with the reason. There are none.
_THEME_ROLE_PREFIXES = ("--c-", "--shadow", "--img-chevron")
# Deliberately identical in both themes: see the comment beside them in tokens.css.
_THEME_CONSTANT = {"--c-paper", "--c-paper-line"}


def _strip(css: str) -> str:
    return _COMMENT.sub("", css)


def _themes() -> tuple[dict[str, str], dict[str, str]]:
    css = _strip(TOKENS.read_text(encoding="utf-8"))
    dark_block = _DARK.search(css)
    assert dark_block, "tokens.css has no dark theme block"
    light = dict(_DECL.findall(css[: dark_block.start()]))
    dark = dict(_DECL.findall(dark_block.group(1)))
    return light, dark


def _luminance(hex_colour: str) -> float:
    digits = hex_colour.lstrip("#")
    if len(digits) == 3:
        digits = "".join(d * 2 for d in digits)
    channels = [int(digits[i : i + 2], 16) / 255 for i in (0, 2, 4)]
    r, g, b = (c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast(a: str, b: str) -> float:
    hi, lo = sorted((_luminance(a), _luminance(b)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)


TEXT, GRAPHIC = 4.5, 3.0

# (foreground role, background role, floor). A pair belongs here when a rule really draws it.
PAIRS = [
    *[("--c-ink", bg, TEXT) for bg in (
        "--c-ground", "--c-card", "--c-sunken", "--c-raised", "--c-field",
        "--c-note-wash", "--c-ok-wash", "--c-danger-wash", "--c-danger-wash-faint",
        "--c-hazard-wash")],
    *[("--c-muted", bg, TEXT) for bg in (
        "--c-ground", "--c-card", "--c-sunken", "--c-raised", "--c-field", "--c-note-wash")],
    *[("--c-heading", bg, TEXT) for bg in ("--c-ground", "--c-card", "--c-sunken")],
    *[("--c-brand", bg, TEXT) for bg in (
        "--c-ground", "--c-card", "--c-sunken", "--c-raised", "--c-field",
        "--c-ok-wash", "--c-note-wash")],
    *[("--c-danger", bg, TEXT) for bg in (
        "--c-ground", "--c-card", "--c-sunken", "--c-raised", "--c-danger-wash",
        "--c-danger-wash-faint", "--c-hazard-wash")],
    *[("--c-on-fill", bg, TEXT) for bg in (
        "--c-fill", "--c-fill-hover", "--c-danger-fill", "--c-danger-fill-hover")],
    # The edge of a control is what says "you can type here" (WCAG 1.4.11).
    *[("--c-control", bg, GRAPHIC) for bg in ("--c-ground", "--c-card", "--c-sunken", "--c-field")],
    ("--c-meter", "--c-raised", GRAPHIC),
    ("--c-meter", "--c-card", GRAPHIC),
    ("--c-focus", "--c-ground", GRAPHIC),
    ("--c-focus", "--c-card", GRAPHIC),
    ("--c-paper-line", "--c-paper", GRAPHIC),
]


@pytest.mark.parametrize("theme", ["light", "dark"])
def test_every_colour_pair_meets_aa(theme: str) -> None:
    light, dark = _themes()
    values = light if theme == "light" else {**light, **dark}
    failures = [
        f"{fg} on {bg}: {contrast(values[fg], values[bg]):.2f} (needs {floor})"
        for fg, bg, floor in PAIRS
        if contrast(values[fg], values[bg]) < floor
    ]
    assert not failures, f"{theme} theme below WCAG AA:\n  " + "\n  ".join(failures)


def test_both_themes_define_the_same_roles() -> None:
    light, dark = _themes()
    themed = {k for k in light if k.startswith(_THEME_ROLE_PREFIXES)} - _THEME_CONSTANT
    assert len(themed) > 25, "token parse collapsed: the comparison below would be vacuous"
    assert themed == set(dark), (
        f"light only: {sorted(themed - set(dark))}; dark only: {sorted(set(dark) - themed)}"
    )


def test_no_raw_colour_outside_the_token_file() -> None:
    offenders = []
    sheets = sorted(p for p in STYLES.glob("*.css") if p != TOKENS)
    assert sheets, "no component stylesheets found"
    for sheet in sheets:
        # Blank out comments but keep their newlines, so the reported line numbers are real.
        css = _COMMENT.sub(lambda m: "\n" * m.group(0).count("\n"), sheet.read_text(encoding="utf-8"))
        for number, line in enumerate(css.splitlines(), 1):
            if ":" in line and _RAW_COLOUR.search(line) and line.strip() not in _RAW_COLOUR_ALLOWED:
                offenders.append(f"{sheet.name}:{number}: {line.strip()}")
    assert not offenders, "use a role from tokens.css instead:\n  " + "\n  ".join(offenders)


def test_every_token_used_is_defined() -> None:
    light, dark = _themes()
    texts = {p: _strip(p.read_text(encoding="utf-8")) for p in [*STYLES.glob("*.css"), *SRC.rglob("*.tsx")]}
    # A component may set its own property inline and read it from a stylesheet (the timeline's --x).
    defined = set(light) | set(dark)
    for text in texts.values():
        defined |= {name for name, _ in _DECL.findall(text)} | set(re.findall(r'"(--[a-z0-9-]+)"', text))
    undefined = [
        f"{path.name}: {name}"
        for path, text in texts.items()
        for name in re.findall(r"var\((--[a-z0-9-]+)", text)
        if name not in defined
    ]
    assert not undefined, f"undefined custom properties draw nothing: {sorted(set(undefined))}"


_INLINE_COLOUR = re.compile(
    r"(?:color|background|backgroundColor|border\w*|fill|stroke|boxShadow)\s*[:=]\s*"
    r"[\"'`{][^\"'`]*(?:#[0-9a-fA-F]{3,8}\b|rgba?\(|\bwhite\b|\bblack\b)"
)
# The signature stroke is stored and printed as ink on white paper, so it is black in both themes.
_INLINE_COLOUR_ALLOWED = {"SignaturePad.tsx"}


def test_no_raw_colour_in_component_markup() -> None:
    offenders = [
        f"{path.relative_to(SRC)}:{number}: {line.strip()}"
        for path in sorted(SRC.rglob("*.tsx"))
        if "__tests__" not in path.parts and path.name not in _INLINE_COLOUR_ALLOWED
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1)
        if _INLINE_COLOUR.search(line)
    ]
    assert not offenders, "inline colours cannot follow the theme:\n  " + "\n  ".join(offenders)
