# Drip

Paint with watercolors that run down the page, drag a palette knife through wet oil and move the light across metallic paint. Drip runs locally in a browser or as an offline Mac app.

**[Start painting](https://drip.voxelmud.com/)** · **[Download for Mac](https://github.com/danielgtaylor/drip/releases/latest/download/Drip-macOS.zip)** · [Release notes and checksum](https://github.com/danielgtaylor/drip/releases/latest)

[![Drip showing the Alpine Lake starter painting, color palette and brush controls](docs/studio.jpg)](https://drip.voxelmud.com/)

## Try it

On your first visit, drag on the lake, start with blank paper or open **Examples**. You can also find the eight studies in the title menu alongside **New painting**. Try changing the light, tilt and drying speed freely. Your first stroke saves a copy with those settings in **My paintings**.

- **Rainfall** shows what happens when a wash reaches damp paper. Change the tilt while the water is moving, then use **Dry** to stop it.
- **Carry** lets you pick up wet blue with a yellow brush. Watch the green fade back to yellow as you paint. Tap the pigment strip beside **Rinse** to compare two sample strokes without changing the brush. Tap **Rinse** for clean yellow.
- **Spillway** lets you guide water around raised oil strokes. Try adding a little more with **Wet**. Turn on **Show wetness** (V) to see water, damp paper and set oil on the active layer. Select another layer to check it. The guide stays out of exports.
- **Gilt** shows how metal catches the light. Drag the lamp under **Light** and watch the reflections shift.

Use a pen, fingertip, trackpad or mouse. With a mouse, slow down for a fuller stroke or flick to taper. Pinch to zoom and use two fingers to pan, or hold Space and drag. Use **Fit canvas** to see the whole sheet again. After your first pen stroke, Drip offers to reserve fingers for pan and zoom so you can rest your hand on the screen. You can change **Draw with pen only** in **Brush settings** at any time. Open **Studio guide** in the title menu for more controls.

Try a stroke under **Brush pressure** to estimate its width at the current zoom. In Oil, open **Tips** to compare the effects of Thickness, Load and Body on the same stroke.

On a phone, tap **Brush** and choose a swatch to go straight back to painting. Swipe up or down to scroll the controls and drag sideways on a slider to adjust it. Tap its number to type a value. Double-tap the track to reset it. **Peel mask** appears beside **Brush** while the current layer has masking fluid. A new phone canvas defaults to 4 × 3 inches at 300 dpi, oriented to fit the available space.

## Keep your paintings

**My paintings** in the title menu holds this browser or Mac app’s local work. Opening two tabs is fine. If both edit the same painting, Drip saves the second edit as a separate copy. The gallery stays on this device and is separate for each browser, website origin and the Mac app. Anyone using the same browser profile can open it.

**Open project** imports an editable copy into **My paintings**. On Mac you can also open a `.drip` file from Finder. Autosave updates the gallery copy. **Save project copy** asks for a new filename and leaves the original alone. Keep a backup somewhere safe. Clearing website data, private browsing and storage limits can cost you local paintings. Drip has no account or cloud backup.

After reopening a painting you can undo up to 48 edits. On built-in examples, Undo stops where you started painting. Drip reconstructs earlier states as needed, so some steps take longer. Redo lasts until your next edit or until you close the painting.

Projects replay the strokes and water flow using the current engine. A future release may paint them a little differently. Use **Export** for a finished PNG or JPEG. Where supported, **Share image** opens your device’s share sheet. Use **Timelapse** to watch or export the process.

## Run Drip

- **Web and iPad** — Use a recent browser with WebAssembly SIMD. WebGPU accelerates supported devices over HTTPS. Drip can also paint on the CPU. On iPad, open the web app in Safari and use Add to Home Screen for quick access.
- **Offline** — Open Drip online once, directly from the Home Screen if you installed it. Check the painting title menu for **Ready offline** before disconnecting. If the browser clears the app files, reconnect and open Drip again. When an update is ready, close all Drip tabs and windows and reopen the app.
- **Mac** — The public beta targets Apple silicon and macOS 13 or later. Unzip the download and move Drip to Applications. The app is ad-hoc signed without Apple notarization. If macOS blocks it, check the source of your download and follow [Apple’s first-launch guidance](https://support.apple.com/en-us/102445). The checksum is alongside the ZIP on the release page.

### Build from source

Use Node.js 24 and npm. For Mac builds, install the Xcode command line tools.

```sh
npm ci
npm run dev
```

| Command | Purpose |
| --- | --- |
| `npm test` | Run the engine, project and storage tests |
| `npm run build` | Type-check and build the static site in `dist/` |
| `npm run preview` | Preview the built site and test offline access on localhost |
| `npm run ipad` | Share the built site on a trusted local network |
| `npm run mac` | Build and locally sign `build/Drip.app` for this Mac |
| `npm run profile` | Measure CPU painting, water flow and shading |

Offline access runs in production builds served over HTTPS or on localhost. The development server skips it. The Mac app bundles the studio and works offline from first launch.

The web and Mac apps share the engine. The paint kernel in `engine/` is already compiled to WebAssembly in `src/kernel.generated.ts`. Only changes to the C code need `npm run kernel`. See [the build script](engine/build.mjs) for compiler and linker requirements. WebGPU pipelines are in [src/gpu](src/gpu).

GitHub Actions tests pull requests and deploys the built site on pushes to `main`. A tag matching the package and Mac versions, such as `v0.1.0`, builds and publishes the Mac ZIP and SHA-256 checksum. The [Mac download link](https://github.com/danielgtaylor/drip/releases/latest/download/Drip-macOS.zip) stays the same across releases.

## License

[MIT](LICENSE). See [third-party notices](public/ThirdPartyNotices.txt) for the bundled libraries, icons and typeface. The Alpine Lake starter is an AI-generated image imported as dry watercolor. The editable examples are recorded Drip projects.


## VoxelMud Kit

This checkout includes the shared files it uses in `vmkit/`. Builds work independently. To update them, edit `vmkit.json` as needed and run `npm run kit:sync -- ../drip` from a sibling `voxel-mud` checkout. Review the diff, run the app tests and include `vmkit/versions.json` with the changes.

Browser projects belong to their original site. If you still use an older installation, save editable copies there before moving to the new address.
