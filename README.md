# Comfy2Nuke_Relight
Pack multi-pass EXRs (Depth, Normals, Mattes, Lighting) in ComfyUI and unpack/relight them in Nuke.
# Comfy2Nuke Relight

Bridge **ComfyUI** and **Foundry Nuke** with a multi-pass EXR workflow. Pack AI-generated beauty, lighting, depth, normal, and matte passes into a single multi-channel EXR in ComfyUI, then unpack, relight, and color-grade everything inside Nuke.

## Features
* **Multi-Pass EXR Packing (ComfyUI):** Bundles beauty, lighting, depth (`Z`), surface normals (`N`), and custom mattes into one clean 32-bit/16-bit EXR file.
* **One-Click Unpack & Relight (Nuke):** Automatically separates AOV layers inside Nuke for 2.5D relighting, depth defocus/fog, matte isolation, and color grading.
* **Pipeline-Ready:** Uses standard VFX channel naming so Nuke's native nodes recognize your data passes out of the box.

## Installation

### ComfyUI Node
1. Navigate to your ComfyUI `custom_nodes` folder:
   ```bash
   cd ComfyUI/custom_nodes/
   ```
2. Clone this repository:
   ```bash
   git clone https://github.com
   ```
3. Restart ComfyUI. Search for **`Comfy2Nuke Relight (EXR)`** in the node menu.

### Nuke Gizmo
1. Copy `Comfy2Nuke_Relight.gizmo` into your `.nuke` directory (`~/.nuke/`).
2. Add the following line to your `menu.py`:
   ```python
   nuke.menu('Nodes').addCommand('Custom/Comfy2Nuke Relight', 'nuke.createNode("Comfy2Nuke_Relight")')
   ```
3. Restart Nuke and press `Tab` to search for **`Comfy2Nuke_Relight`**.

## Included Passes (AOVs)
* **Beauty / Color:** Main RGB output
* **Lighting:** Isolated lighting pass for exposure and tint adjustments
* **Depth (`depth.Z`):** For ZDefocus, depth fog, and atmospheric grading
* **Normals (`N`):** For 2.5D relighting inside Nuke
* **Mattes:** Clean alpha/ID masks for targeted color correction
