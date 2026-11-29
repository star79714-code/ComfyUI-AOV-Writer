"""
Core multilayer EXR writing. No ComfyUI imports, so the test script can use it
standalone. Accepts torch tensors or numpy arrays.

Channel layout written (Nuke-friendly):
    beauty              -> R, G, B   (+ A if alpha given)
    name starts "depth" -> <name>.Z  (single channel, always 32-bit float)
    alpha_N socket (IMAGE or MASK)              -> <name>.alpha  (IMAGE: R channel)
    name starts "matte"/"mask" (IMAGE or MASK) -> <name>.alpha  (IMAGE: R channel)
    other MASK pass     -> <name>.alpha  (per the brief; check_exr.py's "other layers
                           are R/G/B" check fails on it, so name mattes matte*/mask*)
    other IMAGE pass    -> <name>.R, <name>.G, <name>.B
"""

import os
import re
import sys

import numpy as np

HALF_MAX = 65504.0
RESERVED_NAMES = {"r", "g", "b", "a", "alpha", "rgba"}  # would clash with the beauty / Nuke rgba
LAYER_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
MATTE_NAME_RE = re.compile(r"^(matte|mask)", re.IGNORECASE)  # same rule as check_exr.py


class EXRWriteError(ValueError):
    """Raised for any user-facing validation problem."""


def _import_openexr():
    try:
        import OpenEXR
        import Imath
    except ImportError as e:
        raise EXRWriteError(
            "OpenEXR/Imath are not installed in the Python that runs ComfyUI:\n"
            f"  {sys.executable}\n"
            f"Install with:  \"{sys.executable}\" -m pip install OpenEXR\n"
            f"(original error: {e})"
        )
    return OpenEXR, Imath


def to_numpy(t):
    """torch tensor or array -> float32 numpy array, data untouched (no clamp)."""
    if hasattr(t, "detach"):  # torch.Tensor
        t = t.detach().cpu().float().numpy()
    return np.ascontiguousarray(np.asarray(t, dtype=np.float32))


def srgb_to_linear(x):
    """IEC 61966-2-1 inverse transfer. Values > 1 follow the power segment,
    values <= 0.04045 (including negatives) follow the linear segment."""
    x = np.asarray(x, dtype=np.float32)
    lin = x / 12.92
    powr = np.power((np.maximum(x, 0.04045) + 0.055) / 1.055, 2.4)
    return np.where(x <= 0.04045, lin, powr).astype(np.float32)


def _batch(arr, n, label):
    """Broadcast a 1-frame input to n frames; otherwise frame counts must match."""
    b = arr.shape[0]
    if b == n:
        return arr
    if b == 1:
        return np.broadcast_to(arr, (n,) + arr.shape[1:])
    raise EXRWriteError(
        f"'{label}' has {b} frames but beauty has {n}. "
        "Pass a single frame (used for every frame) or the same number of frames."
    )


def _blank_warning(name, arr, as_alpha):
    """Message if a connected layer carries nothing (all black in every frame)."""
    if as_alpha and arr.ndim == 4:
        if not np.any(arr[..., 0]):
            if np.any(arr[..., :3]):
                return (f"'{name}' has no red: alphas use the red channel of an image, but this "
                        "matte is in green/blue. Use a white-on-black matte (or convert it first).")
            return (f"'{name}' is completely black in every frame. Check the connection: "
                    "is the right output of the loader connected?")
        return None
    if np.any(arr):
        return None
    if arr.ndim == 3:  # MASK
        return (f"'{name}' is completely black in every frame. It probably comes from a loader's "
                "alpha/MASK output while the file has no alpha channel. Connect the loader's "
                "IMAGE/sequence output instead.")
    return f"'{name}' is completely black in every frame. Check that the right output is connected."


def build_layers(beauty, alpha=None, passes=(), colorspace="linear", warnings=None):
    """
    Validate inputs and return (n_frames, height, width, layers) where layers is a
    list of (channel_name, array[n,h,w], force_float). Raises EXRWriteError.
    passes: iterable of (layer_name, tensor) — tensor is IMAGE [B,H,W,C] or MASK [B,H,W].
    warnings: optional list; messages about layers that are completely black are
    appended to it (the file is still written: an empty matte can be intentional).
    """
    if beauty is None:
        raise EXRWriteError("'beauty' is required.")
    beauty = to_numpy(beauty)
    if beauty.ndim != 4 or beauty.shape[-1] < 3:
        raise EXRWriteError(
            f"'beauty' must be an IMAGE [batch, height, width, 3]; got shape {tuple(beauty.shape)}."
        )
    n, h, w = beauty.shape[:3]
    rgb = beauty[..., :3]
    if colorspace == "sRGB":
        rgb = srgb_to_linear(rgb)
    elif colorspace != "linear":
        raise EXRWriteError(f"colorspace must be 'linear' or 'sRGB', got '{colorspace}'.")

    layers = [
        ("R", rgb[..., 0], False),
        ("G", rgb[..., 1], False),
        ("B", rgb[..., 2], False),
    ]

    def check_res(arr, label):
        if arr.shape[1:3] != (h, w):
            raise EXRWriteError(
                f"'{label}' is {arr.shape[2]}x{arr.shape[1]} but beauty is {w}x{h}. "
                "All passes must match the beauty resolution."
            )

    if alpha is not None:
        a = to_numpy(alpha)
        if a.ndim == 4 and a.shape[-1] == 1:
            a = a[..., 0]
        if a.ndim != 3:
            raise EXRWriteError(f"'alpha' must be a MASK [batch, height, width]; got {tuple(a.shape)}.")
        check_res(a, "alpha")
        layers.append(("A", _batch(a, n, "alpha"), False))

    seen = {}
    for item in passes:
        # (name, tensor) or (name, tensor, force_alpha) — force_alpha comes from
        # the Writer's alpha_N sockets: always one <name>.alpha channel.
        name, tensor = item[0], item[1]
        force_alpha = len(item) > 2 and bool(item[2])
        if tensor is None:
            continue  # empty optional input: skip silently
        name = (name or "").strip()
        if not name:
            raise EXRWriteError("A pass is connected but its layer name is empty.")
        if name.lower() in RESERVED_NAMES:
            raise EXRWriteError(
                f"Layer name '{name}' is reserved (R, G, B, A, alpha and rgba clash with the beauty's "
                f"channels in Nuke). Pick another name, e.g. 'matte_{name}'."
            )
        if not LAYER_NAME_RE.match(name):
            raise EXRWriteError(
                f"Layer name '{name}' is invalid: use letters, digits and underscores only, "
                "not starting with a digit (dots or spaces break Nuke's layer parsing)."
            )
        key = name.lower()
        if key in seen:
            raise EXRWriteError(
                f"Duplicate layer name '{name}' (already used as '{seen[key]}'). Layer names must be unique."
            )
        seen[key] = name

        arr = to_numpy(tensor)
        if arr.ndim == 4 and arr.shape[-1] == 1:
            arr = arr[..., 0]  # single-channel IMAGE -> treat like a MASK
        if arr.ndim not in (3, 4) or (arr.ndim == 4 and arr.shape[-1] < 3):
            raise EXRWriteError(
                f"Pass '{name}' must be an IMAGE [B,H,W,3] or MASK [B,H,W]; got shape {tuple(arr.shape)}."
            )
        check_res(arr, name)
        if warnings is not None:
            as_alpha = force_alpha or (bool(MATTE_NAME_RE.match(name)) and not key.startswith("depth"))
            msg = _blank_warning(name, arr, as_alpha)
            if msg:
                warnings.append(msg)
        arr = _batch(arr, n, name)

        if force_alpha:                                 # alpha_N socket
            a = arr if arr.ndim == 3 else arr[..., 0]  # IMAGE: take R
            layers.append((f"{name}.alpha", a, False))
        elif key.startswith("depth"):                     # depth, depth_cam, Depth01 ...
            z = arr if arr.ndim == 3 else arr[..., 0]  # IMAGE depth: take R
            layers.append((f"{name}.Z", z, True))       # depth always 32-bit float
        elif MATTE_NAME_RE.match(name):                 # matte*/mask*: always one .alpha channel
            a = arr if arr.ndim == 3 else arr[..., 0]  # IMAGE matte: take R
            layers.append((f"{name}.alpha", a, False))
        elif arr.ndim == 3:
            layers.append((f"{name}.alpha", arr, False))
        else:
            for i, c in enumerate("RGB"):
                layers.append((f"{name}.{c}", arr[..., i], False))

    return n, h, w, layers


def write_sequence(out_dir, filename, start_frame, beauty, alpha=None, passes=(),
                   colorspace="linear", half=False, warnings=None):
    """Write one multilayer EXR per frame. Returns the list of written paths.
    Warnings about completely black layers are appended to `warnings` if given."""
    filename = (filename or "").strip()
    if not filename:
        raise EXRWriteError("'filename' is empty.")
    if any(s in filename for s in ("/", "\\")):
        raise EXRWriteError("'filename' must not contain path separators; put folders in output_path.")
    if filename.lower().endswith(".exr"):
        filename = filename[:-4]

    n, h, w, layers = build_layers(beauty, alpha, passes, colorspace, warnings)

    if half:
        for cname, arr, force_float in layers:
            if force_float:
                continue
            peak = float(np.nanmax(np.abs(arr))) if arr.size else 0.0
            if peak > HALF_MAX:
                raise EXRWriteError(
                    f"Channel '{cname}' has |value| {peak:g}, above the 16-bit half max "
                    f"({HALF_MAX:g}); it would become inf. Use 32-bit float."
                )

    OpenEXR, Imath = _import_openexr()
    FLOAT = Imath.PixelType(Imath.PixelType.FLOAT)
    HALF = Imath.PixelType(Imath.PixelType.HALF)

    os.makedirs(out_dir, exist_ok=True)
    written = []
    for i in range(n):
        header = OpenEXR.Header(w, h)
        header["compression"] = Imath.Compression(Imath.Compression.ZIP_COMPRESSION)
        channels, pixels = {}, {}
        for cname, arr, force_float in layers:
            use_half = half and not force_float
            channels[cname] = Imath.Channel(HALF if use_half else FLOAT)
            frame = arr[i]
            pixels[cname] = np.ascontiguousarray(
                frame.astype(np.float16 if use_half else np.float32)
            ).tobytes()
        header["channels"] = channels
        path = os.path.join(out_dir, f"{filename}.{start_frame + i:04d}.exr")
        out = OpenEXR.OutputFile(path, header)
        try:
            out.writePixels(pixels)
        finally:
            out.close()
        written.append(path)
    return written
