# ComfyUI AOV Writer

Write **multilayer EXR** files with any number of **AOVs / render passes** from **ComfyUI**, ready for compositing and relighting in **Foundry Nuke**. Pack the beauty pass plus AI-generated lighting, depth, normal, and matte passes into a single multi-channel EXR in ComfyUI, then unpack, relight, and color-grade everything inside Nuke.

## Features
* **Multi-Pass EXR Packing (ComfyUI):** Bundles the beauty, lighting, depth (`Z`), surface normals (`N`), and custom mattes into one clean 32-bit/16-bit EXR file.
* **One-Click Unpack & Relight (Nuke):** Automatically separates AOV layers inside Nuke for 2.5D relighting, depth defocus/fog, matte isolation, and color grading.
* **Pipeline-Ready:** Uses standard VFX channel naming so Nuke's native nodes recognize your data passes out of the box.

## Using the AOV Writer node in ComfyUI
* **Socket order:** `beauty`, then the passes (`pass_1`, `pass_2`, ...), then the alphas (`alpha_1`, `alpha_2`, ...), then `extra_passes`.
* **Beauty:** the beauty pass, written as the EXR's `R`, `G`, `B`.
* **Unlimited passes:** the pass group always ends with one empty `pass_N` socket. Connect it and a new one appears. Each pass has its own `pass_N layer name` field, which becomes the layer name in Nuke.
* **Unlimited alphas:** connect mattes to the `alpha_N` sockets (`alpha_1`, `alpha_2`, ...). They grow the same way as passes, and each is written as a single `<name>.alpha` layer. A black-and-white IMAGE works too (its red channel is used). Note: ComfyUI's **Load Image** gives its MASK output inverted (transparent = white), so put an **InvertMask** node between it and the alpha socket.
* **Layer names from your folders:** when a pass or alpha comes from a loader (Load Image, Load Video, VHS loaders, Load EXR / EXR sequence, folder loaders), its layer name is the name of the folder the files are in: `.../matte_fire/fire_####.exr` gives `matte_fire`, a folder `.../Depth/` gives `depth`. A file straight in ComfyUI's input folder uses its own name (`albedo.png` gives `albedo`; frame numbers and extensions are removed, camera names like `IMG_2013` stay whole). Reroutes and image/mask conversions in between are skipped. Picking another file updates the name. Typed names are never overwritten; clear the field to go back to the automatic name. If no loader is involved (for example a model node in between), the name keeps its default. In workflows saved before this feature, default names (`depth`, `matte_1`, `pass_5`, ...) also switch to the automatic name; names you typed are kept.
* **Removing a pass or alpha:** disconnect it. The rest are renumbered and keep their names. Passes always stay together, and so do alphas.
* **Naming rules:** names starting with `depth` are written as `<name>.Z` (always 32-bit). Names starting with `matte` or `mask` become `<name>.alpha`. Other IMAGE passes become `<name>.R/G/B`. Use letters, digits and `_` only, and every name must be unique across alphas, passes and the Add Pass chain. `alpha`, `rgba`, `R`, `G`, `B` and `A` are reserved.
* **Black-layer warning:** if a pass or alpha is completely black in every frame, a warning pops up in ComfyUI (and in the Terminal) naming the layer. The most common cause: the loader's alpha/MASK output is connected but the file has no alpha channel. Connect the loader's IMAGE/sequence output instead. The EXR is still written, since an empty matte can be intentional.
* **`extra_passes` (optional):** a chain input. Connect the `passes` output of one or more **AOV Add Pass (EXR)** nodes here, for example to build a pass list in a subgraph. You don't need it for normal use.
* Workflows saved with older versions still open: names are carried over, a link into the `plate` input (its name for a while) moves to `beauty`, and a link into the old `alpha` input moves to `alpha_1`.
