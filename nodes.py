import os

try:
    from .exr_core import write_sequence, EXRWriteError
except ImportError:  # imported standalone by the test script
    from exr_core import write_sequence, EXRWriteError

ANY = "*"  # accepts IMAGE or MASK; type is checked at run time
NUM_PASSES = 4
DEFAULT_NAMES = ["depth", "normal", "matte_1", "matte_2"]
PASSES_TYPE = "EXR_PASSES"


def _resolve_out_dir(output_path):
    import folder_paths
    base = folder_paths.get_output_directory()
    output_path = (output_path or "").strip()
    if not output_path:
        return base
    if os.path.isabs(output_path):
        return output_path
    return os.path.join(base, output_path)


class MLEXR_AddPass:
    """Chainable: appends one named pass to an EXR_PASSES list."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "pass_image": (ANY, {"tooltip": "IMAGE (-> name.R/G/B) or MASK (-> name.alpha)"}),
                "layer_name": ("STRING", {"default": "aov"}),
            },
            "optional": {
                "passes": (PASSES_TYPE,),
            },
        }

    RETURN_TYPES = (PASSES_TYPE,)
    RETURN_NAMES = ("passes",)
    FUNCTION = "add"
    CATEGORY = "image/exr"

    def add(self, pass_image, layer_name, passes=None):
        # new list each time: never mutate a cached upstream output
        return (list(passes or []) + [(layer_name, pass_image)],)


class MLEXR_Writer:
    @classmethod
    def INPUT_TYPES(cls):
        optional = {"alpha": ("MASK",)}
        for i in range(NUM_PASSES):
            optional[f"pass_{i + 1}"] = (ANY, {"tooltip": "IMAGE or MASK"})
        optional["extra_passes"] = (PASSES_TYPE, {"tooltip": "From 'EXR Add Pass' chain"})

        required = {
            "beauty": ("IMAGE",),
            "output_path": ("STRING", {"default": "exr"}),
            "filename": ("STRING", {"default": "render"}),
            "start_frame": ("INT", {"default": 1001, "min": 0, "max": 9999999}),
            "colorspace": (["linear", "sRGB"], {"default": "linear"}),
            "bit_depth": (["32-bit float", "16-bit half"], {"default": "32-bit float"}),
        }
        for i in range(NUM_PASSES):
            required[f"pass_{i + 1}_name"] = ("STRING", {"default": DEFAULT_NAMES[i]})
        return {"required": required, "optional": optional}

    RETURN_TYPES = ()
    FUNCTION = "write"
    OUTPUT_NODE = True
    CATEGORY = "image/exr"

    def write(self, beauty, output_path, filename, start_frame, colorspace, bit_depth,
              alpha=None, extra_passes=None, **kwargs):
        passes = []
        for i in range(NUM_PASSES):
            passes.append((kwargs.get(f"pass_{i + 1}_name", ""), kwargs.get(f"pass_{i + 1}")))
        passes.extend(extra_passes or [])

        try:
            written = write_sequence(
                _resolve_out_dir(output_path), filename, start_frame, beauty,
                alpha=alpha, passes=passes, colorspace=colorspace,
                half=(bit_depth == "16-bit half"),
            )
        except EXRWriteError as e:
            raise ValueError(f"[Multilayer EXR Writer] {e}") from None

        first, last = written[0], written[-1]
        msg = f"[Multilayer EXR Writer] wrote {len(written)} file(s): {first}" + (
            f" ... {os.path.basename(last)}" if len(written) > 1 else "")
        print(msg)
        return {"ui": {"text": [msg]}}


NODE_CLASS_MAPPINGS = {
    "MLEXR_Writer": MLEXR_Writer,
    "MLEXR_AddPass": MLEXR_AddPass,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "MLEXR_Writer": "Multilayer EXR Writer",
    "MLEXR_AddPass": "EXR Add Pass",
}
