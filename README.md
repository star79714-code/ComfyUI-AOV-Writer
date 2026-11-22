# Comfy2Nuke Relight

Bridge **ComfyUI** and **Foundry Nuke** with a multi-pass EXR workflow. Pack AI-generated beauty, lighting, depth, normal, and matte passes into a single multi-channel EXR in ComfyUI, then unpack, relight, and color-grade everything inside Nuke.

## Features
* **Multi-Pass EXR Packing (ComfyUI):** Bundles beauty, lighting, depth (`Z`), surface normals (`N`), and custom mattes into one clean 32-bit/16-bit EXR file.
* **One-Click Unpack & Relight (Nuke):** Automatically separates AOV layers inside Nuke for 2.5D relighting, depth defocus/fog, matte isolation, and color grading.
* **Pipeline-Ready:** Uses standard VFX channel naming so Nuke's native nodes recognize your data passes out of the box.
