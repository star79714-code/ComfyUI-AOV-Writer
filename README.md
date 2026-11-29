# ComfyUI AOV Writer

Write **multilayer EXR** files with any number of **AOVs / render passes** from **ComfyUI**, ready for compositing and relighting in **Foundry Nuke**. Pack AI-generated beauty, lighting, depth, normal, and matte passes into a single multi-channel EXR in ComfyUI, then unpack, relight, and color-grade everything inside Nuke.

## Features
* **Multi-Pass EXR Packing (ComfyUI):** Bundles beauty, lighting, depth (`Z`), surface normals (`N`), and custom mattes into one clean 32-bit/16-bit EXR file.
* **One-Click Unpack & Relight (Nuke):** Automatically separates AOV layers inside Nuke for 2.5D relighting, depth defocus/fog, matte isolation, and color grading.
* **Pipeline-Ready:** Uses standard VFX channel naming so Nuke's native nodes recognize your data passes out of the box.

## Using the AOV Writer node in ComfyUI
* **Unlimited passes:** the node always shows one empty `pass_N` socket at the bottom. Connect it and a new one appears. Each pass has its own `pass_N layer name` field, which becomes the layer name in Nuke.
* **Removing a pass:** disconnect it. The remaining passes are renumbered and keep their names.
* **Naming rules:** names starting with `depth` are written as `<name>.Z` (always 32-bit). Names starting with `matte` or `mask` become `<name>.alpha`. Other IMAGE passes become `<name>.R/G/B`. Use letters, digits and `_` only, and every name must be unique.
* **`extra_passes` (optional):** a chain input. Connect the `passes` output of one or more **AOV Add Pass (EXR)** nodes here, for example to build a pass list in a subgraph. You don't need it for normal use.
* Workflows saved with the old 4-socket version still open; their pass names are carried over.
