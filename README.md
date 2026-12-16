# Pen Plotter Maker

Turn an image into pen-plotter G-code for the **Bambu Lab A1 with the rubber-band pen holder**,
using the same start/setup/end routine as `nyc_marathon_A1.gcode`.

## Use it

**Online:** https://konvs97.github.io/Penplottermaker-/ (published from `main` by GitHub Actions).
Or open `index.html` in a browser with `plotter.js` next to it. Images never leave your computer.

1. Drop in an image (PNG, JPG, SVG). Use the buttons under it to rotate 90° left/right or flip it.
2. Pick the **paper**: light (dark parts get drawn) or dark (light parts get drawn).
3. Pick the number of **pens** (1–4). With 2+ pens the page finds that many main colours,
   shows which pen colour goes first, and puts a pen-swap window between colours.
   Tap a pen's colour dot to choose the pen you actually have for that part of the image
   ("Back to automatic colours" undoes it). Pens are drawn lightest first.
4. Pick a style:
   - **Outlines** traces edges (logos, drawings, text)
   - **Shading** hatches dark areas, cross-hatching darker tones (photos)
   - **Both**

   To mix styles, open **Paint areas** above the preview and paint over the picture with a brush:
   Outlines, Shading, Both, or Nothing (leave that part out). The eraser takes an area back to the
   style above, and Undo/Clear are next to the brush size. Painting works with a finger on a phone too.
   With 2+ pens you can also set a style per colour in the pen list (for example: blue background as
   outlines only, or left out). Painted areas win over the colour's style, which wins over the style above.
5. Set the width, detail and darkness, check the preview, and click **Download for A1 (.gcode.3mf)**.
   Copy the file to the top level of the SD card and start it from the printer screen. On a Mac,
   Finder also writes a hidden twin named `._<name>` that the printer lists as well; picking it makes
   the printer say "print complete" or "could not parse" straight away. Remove the twins with
   `dot_clean -m "/Volumes/NO NAME"` (use your card's name) or just pick the name without `._`.
   **Plain .gcode instead** still gives the bare G-code.
   Above the preview, **Toolpath** shows every move in plotting order (dashed red = pen up).
   Drag the slider or press play to watch the plot, with the pen position and what it is doing.
   Under the preview: the estimated plot time, when it would finish if you start now, a time
   breakdown (drawing, moving, pen up/down, pen swaps, setup) and the time per pen.

Your machine settings, pen colours and drawing options are remembered in your browser for next time
(the image is not). **Reset to defaults** under the download button clears them.

## At the printer

- Mark a dot on the paper where the **bottom-right corner** of the drawing should go.
- Start the job with the pen holder **raised**. The A1 homes, moves to the dot (X190 Y37 by default) and beeps.
- You have about 90 s: lower the holder with the pen loose, slide the paper so the dot is under the pen,
  fix it with magnets, let the tip just touch the dot, tighten. A double beep means 15 s left.
- With several pens: after each colour the head returns to the dot and beeps again. You get the
  same 90 s to swap in the next pen (the G-code comments name it) and let its tip touch the dot.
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
- `plotter.js`: colour clustering (k-means, paper colour fixed), image to paths (marching-squares
  outlines, hatching), path ordering, G-code writer with pen swaps, time estimate and toolpath for the preview. Also works in Node: `require('./plotter.js')`.
- `.github/workflows/pages.yml`: publishes the page to GitHub Pages on every push to `main`
  (Settings → Pages → Source: GitHub Actions).
- `samples/`: example input images and the G-code generated from them. Not part of the deployed page.
