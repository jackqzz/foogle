# build/ — app icons

Generated offline with PowerShell + `System.Drawing` (GDI+). No ImageMagick, no `npx`, no network, no downloaded assets.

| File | Contents |
|---|---|
| `icon.png` | 512×512, `Format32bppArgb` (RGBA). Master artwork. |
| `icon.ico` | 7 entries: 16 / 24 / 32 / 48 / 64 / 128 / 256, every entry a PNG payload (Vista+ PNG-in-ICO), 32 bpp. |
| `icon-16.png` | 16×16 tray asset — taken from the small-size redraw, not a downscale. |
| `icon-24.png` | 24×24 tray asset — same source. |
| `icon-16@8x.png` / `icon-24@8x.png` / `icon-32@8x.png` | 8× nearest-neighbour blow-ups of the three small sizes, for eyeballing counter legibility. Inspection artefacts, not shipped. |
| `make-icons.ps1` | The generator. Idempotent — rerunning overwrites the same paths. |

## Artwork

**512 master (`icon.png`, and every size ≥ 48 px)**
- Rounded square (`r = 116/512`) filled with a diagonal gradient `#0b0f16 → #16203a`, plus a faint blue rim glow from four stacked low-alpha round-rect strokes.
- Heavy `S` glyph (`Arial Black` preferred, falling back through `Segoe UI Black` / `Impact` / `Arial Bold` / `Segoe UI Bold` / `Tahoma Bold`) scaled to ~75% of the canvas, given a 4.5 px round-joined outline so the stroke survives downscaling, filled with a diagonal `#4f8cff → #7f5bff` gradient over a soft blue halo.

**Small sizes (16 / 24 / 32 px) — drawn from scratch**
- Flat `#101827` background, no gradient, no rim glow, no rim stroke. Rounded corners 3 px / 4 px / 5 px, 1 px transparent inset all round.
- `S` glyph at 78% of the canvas height, **no synthetic thickening**, centred; solid `#7f9dff` at 16 px, `#6f9dff → #8b6bff` gradient at 24/32 px.
- 32 px only: one 1 px `#2a3a55` hairline just inside the edge.
- Everything is rasterised at 8× and downsampled 8× → 2× → 1× (`HighQualityBicubic`), so edges are coverage-accurate instead of smeared.

## Why the small sizes are drawn separately

A straight downscale of the 512 master does not survive 16 px, for three independent reasons:

1. **The background decoration becomes noise.** The diagonal background gradient, the four-stroke rim glow and the 1 px rim sheen are sub-pixel details at 16 px. Downscaled they do not disappear — they average into a 1 px dirty grey fringe around the whole tile, which is exactly the "脏边" look.
2. **The stroke-to-counter ratio is wrong.** The master's S is scaled to ~75% and then thickened for the 512 canvas. At 16 px that S has a ~3 px stroke but only ~0.6 px of counter, so the two counters fill in and the mark reads as a solid block (or an "8"). Shrinking further cannot recover them: the counter has to be *re-proportioned*, not resampled.
3. **Anti-aliasing budget.** A 32× downscale spreads each edge over a wide filter kernel, so a 16 px glyph ends up with 2–3 px of half-transparent fringe per edge — the "糊成一团" symptom. Rasterising at 8× and stepping down 8×→2×→1× keeps every edge at one pixel of coverage.

So the small sizes trade decoration for structure: flat fill, no glow, no rim stroke, a plain glyph at 78% height with no extra outline, and a larger rounded radius relative to the tile (3–5 px). The goal at 16 px is *"a bright blue S block that is still recognisably an S"*: both counters stay open, the silhouette stays clean, and no detail survives that would only add grease.

## Regenerate

From the project root (`gugugaga-desktop`):

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\build\make-icons.ps1
```

From inside `build\`:

```powershell
pwsh -NoProfile -File .\make-icons.ps1
```

Parameters:

| Parameter | Default | Meaning |
|---|---|---|
| `-OutDir <path>` | `$PSScriptRoot` | output directory |
| `-SmallRedraw <bool>` | `$true` | `$true` redraws 16/24/32 from scratch; `$false` returns to plain downscaling of the 512 master for every size |
| `-WritePreviews <bool>` | `$true` | write the `icon-NN@8x.png` inspection sheets |

Example — old behaviour, no small redraw, no previews:

```powershell
pwsh -NoProfile -File .\build\make-icons.ps1 -SmallRedraw $false -WritePreviews $false
```

## ICO assembly

`icon.ico` is hand-packed rather than built with `System.Drawing.Icon`:

1. `ICONDIR` — 6 bytes: `reserved=0` (u16), `type=1` (u16), `count=7` (u16).
2. 7 × 16-byte `ICONDIRENTRY` — width, height (`0` encodes 256), color count `0`, reserved `0`, planes `1`, bit count `32`, payload byte length, payload file offset.
3. Payloads — the PNG bytes of each rendered size, concatenated in the same order. 16/24/32 come from the small-size redraw, 48/64/128/256 from the 512 master.

## Notes / pitfalls hit while building

- `Add-Type -AssemblyName System.Drawing.Drawing2D` fails with *"cannot find path …\System.Drawing.Drawing2D.dll"* — the `Drawing2D` namespace ships inside `System.Drawing`; only `Add-Type -AssemblyName System.Drawing` is needed (the script tries that first, then `System.Drawing.Common`).
- `New-Object System.Drawing.Bitmap($w,$h)` throws *"Parameter is not valid"* when the dimensions arrive as `double`; cast to `[int]` explicitly.
- A thick outline stroke on the 512 glyph quickly closes the S counters and turns the mark into an "8" (seen at ~32 px of thickening). Outline width is capped at `4.5 px` at 512.
- The first attempt at the small S used a geometric arc-to-arc path. The middle diagonal was wide enough to cross the whole glyph centre and erased both counters — the small sizes now use a real glyph outline, which keeps the stroke/counter ratio correct by construction.
- `System.Drawing.Icon(path, 256, 256)` reports `128×128` because GDI+ clamps the picker; the 256 PNG entry itself is present and decodes to 256×256 (verified by reading each FDE payload as a PNG stream).
- Rendered pixels are transparent outside the rounded square, so the icon composites cleanly on both light and dark taskbars.
