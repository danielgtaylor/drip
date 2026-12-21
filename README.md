# Drip

Paint with watercolors that run down the page, drag a palette knife through wet oil and move the light across metallic paint. Drip runs locally in a browser or as an offline Mac app.

**[Start painting](https://danielgtaylor.github.io/drip/)** · **[Download for Mac](https://github.com/danielgtaylor/drip/releases/latest/download/Drip-macOS.zip)** · [Release notes and checksum](https://github.com/danielgtaylor/drip/releases/latest)

[![Drip showing the Alpine Lake starter painting, color palette and brush controls](docs/studio.jpg)](https://danielgtaylor.github.io/drip/)

## Try it

Drag on the lake or choose **Start with blank paper** on the first visit. The title menu has **New painting** for choosing a paper and size, and **Examples** for eight editable studies. Preview as many as you like. Editing a study adds your copy to **My paintings**.

- **Rainfall** shows what happens when a wash reaches damp paper. Change the tilt while the water is moving, then use **Dry** to stop it.
- **Spillway** lets you guide water around raised oil strokes. Try adding a little more with **Wet**.
- **Gilt** shows how metal catches the light. Drag the lamp under **Light** and watch the reflections shift.

Use a pen, fingertip, trackpad or mouse. With a mouse, slow down for a fuller stroke or flick to taper. Pinch to zoom and use two fingers to pan, or hold Space and drag. Use **Fit canvas** to see the whole sheet again. To rest your hand on a tablet while drawing, turn on **Draw with pen only** in **Brush settings**. Open **Studio guide** in the title menu for more controls.

On a phone, **Brush** opens the paint controls and palette. The picker, hand and rinse sit at the top of a narrow screen. A new phone canvas defaults to 4 × 3 inches at 300 dpi, oriented to fit the available space.

## Keep your paintings

**My paintings** in the title menu holds this browser or Mac app’s local work. Opening two tabs is fine. If both edit the same painting, Drip saves the second edit as a separate copy. The gallery stays on this device and is separate for each browser, website origin and the Mac app. Anyone using the same browser profile can open it.

**Save project** downloads an editable `.drip` file. Keep a backup somewhere safe. Clearing website data, private browsing and storage limits can cost you local paintings. Drip has no account or cloud backup.

Projects replay the strokes and water flow using the current engine. A future release may paint them a little differently. Use **Export** for a finished PNG or JPEG and **Timelapse** to watch or export the process.

## Run Drip

- **Web and iPad** — Use a recent browser with WebAssembly SIMD. WebGPU accelerates supported devices over HTTPS. Drip can also paint on the CPU. On iPad, open the web app in Safari and use Add to Home Screen for quick access.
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
| `npm run preview` | Preview the built site locally |
| `npm run ipad` | Share the built site on a trusted local network |
| `npm run mac` | Build and locally sign `build/Drip.app` for this Mac |
| `npm run profile` | Measure CPU painting, water flow and shading |

The web and Mac apps share the engine. The paint kernel in `engine/` is already compiled to WebAssembly in `src/kernel.generated.ts`. Only changes to the C code need `npm run kernel`. See [the build script](engine/build.mjs) for compiler and linker requirements. WebGPU pipelines are in [src/gpu](src/gpu).

GitHub Actions tests pull requests and deploys the built site on pushes to `main`. A tag matching the package and Mac versions, such as `v0.1.0`, builds and publishes the Mac ZIP and SHA-256 checksum. The [Mac download link](https://github.com/danielgtaylor/drip/releases/latest/download/Drip-macOS.zip) stays the same across releases.

## License

[MIT](LICENSE). See [third-party notices](public/ThirdPartyNotices.txt) for the bundled libraries, icons and typeface. The Alpine Lake starter is an AI-generated image imported as dry watercolor. The editable examples are recorded Drip projects.
