import os
import re

try:
    from .exr_core import write_sequence, EXRWriteError
except ImportError:  # imported standalone by the test script
    from exr_core import write_sequence, EXRWriteError

ANY = "*"  # accepts IMAGE or MASK; type is checked at run time
PASSES_TYPE = "EXR_PASSES"
DEFAULT_NAMES = ["depth", "normal", "matte_1", "matte_2"]
PASS_INPUT_RE = re.compile(r"^pass_(\d+)$")


def default_pass_name(index):
    """1-based index -> default layer name (kept in sync with js/dynamic_passes.js)."""
    return DEFAULT_NAMES[index - 1] if index <= len(DEFAULT_NAMES) else f"pass_{index}"


class FlexibleOptionalInputs(dict):
    """'optional' dict that claims to contain every key.

    The frontend (js/dynamic_passes.js) adds pass_N sockets and pass_N_name text
    fields on the fly. ComfyUI only forwards inputs it finds in INPUT_TYPES, so
    any unknown key is reported as an ANY-typed optional input and reaches
    write(**kwargs). Same pattern as rgthree's Power Lora Loader.
    """

    def __init__(self, data):
        super().__init__(data)
        self.data = dict(data)

    def __getitem__(self, key):
        if key in self.data:
            return self.data[key]
        return (ANY,)

    def __contains__(self, key):
        return True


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
                "passes": (PASSES_TYPE, {"tooltip": "Optional: previous 'EXR Add Pass' in the chain"}),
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
    """Packs beauty + any number of passes into one multilayer EXR per frame.

    Pass sockets grow automatically in the UI: connect the last empty
    'pass_N' and a new one appears, each with its own layer-name field.
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "beauty": ("IMAGE",),
                "output_path": ("STRING", {"default": "exr"}),
                "filename": ("STRING", {"default": "render"}),
                "start_frame": ("INT", {"default": 1001, "min": 0, "max": 9999999}),
                "colorspace": (["linear", "sRGB"], {"default": "linear"}),
                "bit_depth": (["32-bit float", "16-bit half"], {"default": "32-bit float"}),
            },
            "optional": FlexibleOptionalInputs({
                "alpha": ("MASK",),
                "extra_passes": (PASSES_TYPE, {
                    "tooltip": "Optional chain input: connect the 'passes' output of an "
                               "'EXR Add Pass' node here. Not needed for normal use; the "
                               "pass_N sockets grow automatically.",
                }),
            }),
        }

    RETURN_TYPES = ()
    FUNCTION = "write"
    OUTPUT_NODE = True
    CATEGORY = "image/exr"

    @staticmethod
    def collect_passes(kwargs):
        """Gather (name, tensor) from every pass_N socket, ordered by N."""
        indices = sorted(int(m.group(1)) for k in kwargs if (m := PASS_INPUT_RE.match(k)))
        passes = []
        for i in indices:
            name = kwargs.get(f"pass_{i}_name")
            if name is None:  # API prompt without the name field
                name = default_pass_name(i)
            passes.append((name, kwargs.get(f"pass_{i}")))
        return passes

    def write(self, beauty, output_path, filename, start_frame, colorspace, bit_depth,
              alpha=None, extra_passes=None, **kwargs):
        passes = self.collect_passes(kwargs)
        passes.extend(extra_passes or [])

        try:
            written = write_sequence(
                _resolve_out_dir(output_path), filename, start_frame, beauty,
                alpha=alpha, passes=passes, colorspace=colorspace,
                half=(bit_depth == "16-bit half"),
            )
        except EXRWriteError as e:
            raise ValueError(f"[Comfy2Nuke Relight] {e}") from None

        layer_count = sum(1 for _, t in passes if t is not None)
        first, last = written[0], written[-1]
        msg = (f"[Comfy2Nuke Relight] wrote {len(written)} file(s) with {layer_count} pass(es): {first}"
               + (f" ... {os.path.basename(last)}" if len(written) > 1 else ""))
        print(msg)
        return {"ui": {"text": [msg]}}


NODE_CLASS_MAPPINGS = {
    "MLEXR_Writer": MLEXR_Writer,
    "MLEXR_AddPass": MLEXR_AddPass,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "MLEXR_Writer": "Comfy2Nuke Relight (Multilayer EXR Writer)",
    "MLEXR_AddPass": "EXR Add Pass",
}

WEB_DIRECTORY = "./js"
