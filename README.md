# Pen Plotter Maker

Turn an image into pen-plotter G-code for the **Bambu Lab A1 with the rubber-band pen holder**,
using the same start/setup/end routine as `nyc_marathon_A1.gcode`.

## Use it

1. Open `index.html` in a browser (keep `plotter.js` next to it). Nothing to install, nothing is uploaded.
2. Drop in an image (PNG, JPG, SVG).
3. Pick a style:
   - **Outlines** traces edges (logos, drawings, text)
   - **Shading** hatches dark areas, cross-hatching darker tones (photos)
   - **Both**
4. Set the width, detail and darkness, check the preview, and click **Download G-code**.

## At the printer

- Mark a dot on the paper where the **bottom-right corner** of the drawing should go.
- Start the job with the pen holder **raised**. The A1 homes, moves to the dot (X190 Y37 by default) and beeps.
- You have about 90 s: lower the holder with the pen loose, slide the paper so the dot is under the pen,
  fix it with magnets, let the tip just touch the dot, tighten. A double beep means 15 s left.
- When done, raise the pen holder before the next job.

## Defaults (from the marathon file)

| Setting | Value |
|---|---|
| Alignment dot | X190 Y37 (bottom-right of the drawing) |
| Max drawing area | 185 × 223 mm |
| Pen down / up | Z0 / Z4 at F1800 (Z0 = tip touching the paper, set with `G92 Z0`) |
| Draw / travel speed | F3000 / F12000 |

All of these can be changed under **Machine settings**.

## Files

- `index.html`: the page (UI and preview)
- `plotter.js`: image to paths (marching-squares outlines, hatching), path ordering, G-code writer. Also works in Node: `require('./plotter.js')`.
