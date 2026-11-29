// ComfyUI AOV Writer: auto-growing sockets for the AOV Writer node.
//
// Socket order: beauty, pass_1..N, alpha_1..M, extra_passes. Two groups
// grow on their own and always stay together:
//   alpha_1, alpha_2, ...  alphas; each is written as one <name>.alpha channel
//   pass_1, pass_2, ...    any pass (IMAGE -> R/G/B, MASK -> alpha, depth* -> Z)
//
// Each group always ends with exactly one empty socket. Connect it and a new
// empty one appears. Disconnect one and it is removed, and the rest are
// renumbered (their layer names travel with them). Every socket has a matching
// "<socket>_name" text field: the layer name you'll see in Nuke.
//
// Layer names from folders: a connected socket whose name is not one you typed
// takes the name of the folder its file sits in (".../matte_fire/x_####.exr"
// -> matte_fire); a file straight in ComfyUI's input folder uses its own name.
// Typing a name keeps it; clearing the field goes back to the file name.
//
// The Python side (nodes.py, FlexibleOptionalInputs) accepts any alpha_N /
// pass_N pair, so there is no upper limit.

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const NODE_CLASS = "MLEXR_Writer";
const INPUT = 1; // LiteGraph.INPUT
const DEFAULT_PASS_NAMES = ["depth", "normal", "matte_1", "matte_2"]; // keep in sync with nodes.py
const RESERVED = new Set(["r", "g", "b", "a", "alpha", "rgba"]); // keep in sync with exr_core.py

// Order here = order of the name fields on the node.
const GROUPS = [
    {
        prefix: "pass",
        first: 1,
        colorType: null, // grey: ComfyUI's colour for "any type" sockets
        prop: "c2n_pass_names", // key kept from v2 so those workflows keep their names
        autoProp: "aov_pass_auto",
        defaultName: (n) => (n <= DEFAULT_PASS_NAMES.length ? DEFAULT_PASS_NAMES[n - 1] : `pass_${n}`),
        tooltip: "IMAGE (-> name.R/G/B) or MASK (-> name.alpha). Connect to add another pass.",
        fieldLabel: (n) => `pass_${n} layer name`,
        reservedFix: "layer",
    },
    {
        prefix: "alpha",
        first: 1,
        colorType: "MASK", // green like mask sockets, though it also accepts images
        prop: "aov_alpha_names",
        autoProp: "aov_alpha_auto",
        defaultName: (n) => `alpha_${n}`,
        tooltip: "Alpha: MASK or black-and-white IMAGE -> <name>.alpha. Connect to add another.",
        fieldLabel: (n) => `alpha_${n} layer name`,
        reservedFix: "matte",
    },
];
for (const g of GROUPS) {
    g.socketRe = new RegExp(`^${g.prefix}_(\\d+)$`);
    g.nameRe = new RegExp(`^${g.prefix}_(\\d+)_name$`);
}

const PASS = GROUPS.find((g) => g.prefix === "pass");
const ALPHA = GROUPS.find((g) => g.prefix === "alpha");

// Sockets placed by this script, in node order after "beauty":
//   pass_1 ... pass_N, alpha_1 ... alpha_M, extra_passes
const SINGLES = {
    extra_passes: {
        type: "EXR_PASSES",
        tooltip: "Optional chain input: connect the 'passes' output of an 'AOV Add Pass' node.",
    },
};
const LAYOUT = [{ group: PASS }, { group: ALPHA }, { single: "extra_passes" }];
// Older versions had a separate main "alpha" input; its link moves to alpha_1.
const isLeftoverAlpha = (inp) => inp.name === "alpha";
// The main input is "beauty". For a while it was called "plate": workflows
// saved then have a "plate" socket whose link moves to "beauty". Only done
// when the node really has a "beauty" input, so a mismatch between the
// running Python code and this script never removes a socket.
const MAIN_INPUT = "beauty";
const OLD_MAIN_INPUT = "plate";
const hasMain = (node) => (node.inputs ?? []).some((i) => i.name === MAIN_INPUT);
const isLeftoverMain = (node, inp) => inp.name === OLD_MAIN_INPUT && hasMain(node);
const isSingle = (inp) => Object.prototype.hasOwnProperty.call(SINGLES, inp.name);

const num = (re, name) => Number(name.match(re)[1]);
const sockets = (node, g) => (node.inputs ?? []).filter((inp) => g.socketRe.test(inp.name));
const isDynamicSocket = (inp) => GROUPS.some((g) => g.socketRe.test(inp.name));
const isNameSocket = (inp) => GROUPS.some((g) => g.nameRe.test(inp.name)); // left over from v1 workflows
const nameWidgets = (node, g) => (node.widgets ?? []).filter((w) => g.nameRe.test(w.name));
const isDynamicWidget = (w) => GROUPS.some((g) => g.nameRe.test(w.name));
const findNameWidget = (node, g, n) => (node.widgets ?? []).find((w) => w.name === `${g.prefix}_${n}_name`);
const widgetFor = (node, g, inp) => findNameWidget(node, g, num(g.socketRe, inp.name));

// Names the node fills in by itself (not typed by the user).
const isDefaultName = (v) =>
    !String(v ?? "").trim() ||
    DEFAULT_PASS_NAMES.includes(String(v)) ||
    /^(pass|alpha)_\d+(_\d+)?$/.test(String(v));

function saveNames(node) {
    node.properties ??= {};
    for (const g of GROUPS) {
        const names = [];
        const autos = [];
        for (const w of nameWidgets(node, g)) {
            const k = num(g.nameRe, w.name) - g.first;
            names[k] = w.value;
            autos[k] = !!w.aovAuto;
        }
        node.properties[g.prop] = Array.from(names, (v, k) => v ?? g.defaultName(k + g.first));
        node.properties[g.autoProp] = Array.from(autos, (v) => !!v);
    }
}

function uniqueName(wanted, taken) {
    if (!taken.has(wanted.toLowerCase())) return wanted;
    let k = 2;
    while (taken.has(`${wanted}_${k}`.toLowerCase())) k++;
    return `${wanted}_${k}`;
}

// "Depth Anything V2" -> "depth_anything_v2" (valid EXR/Nuke layer name)
function slug(text) {
    let s = String(text ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
    if (/^[0-9]/.test(s)) s = `l_${s}`;
    return s.slice(0, 48).replace(/_+$/, "");
}

function getLink(graph, id) {
    const links = graph?.links;
    return links?.get?.(id) ?? links?.[id];
}

// ---------------------------------------------------------------- file names

// Fields that hold the loaded file / folder on the loader nodes installed in
// this ComfyUI (Load Image, Load Video, VHS, Load EXR, folder loaders, ...).
const FILE_WIDGET_NAMES = new Set([
    "image", "video", "file", "filename", "file_name", "file_path", "filepath", "path",
    "directory", "directory_path", "folder", "dir", "image_folder", "image_path",
    "image_path_or_url", "path_or_urls", "video_path", "images_path", "input_path",
    "sequence_path", "url",
]);
// Nodes that only pass the picture through: look past them for the file.
const PASS_THROUGH_RE =
    /reroute|^ImageToMask$|^MaskToImage$|^InvertMask$|^ImageInvert$|^GetVideoComponents$|^VHS_SplitImages$|^ImageFromBatch$/i;
const CAMERA_PREFIX_RE = /^(img|dsc|dscf|dscn|pxl|mvi|gopr|gp|vid|mov|p|dji)$/i;

// Folders that say nothing about the content: fall back to the file name.
const GENERIC_DIRS = new Set(["input", "output", "temp", "clipspace", "3d"]);

// Tidy one path part: "matte_car.1001.exr" -> "matte_car", "albedo_####" ->
// "albedo", "LHC1_snowlot_frame1001" -> "LHC1_snowlot", "IMG_2013" stays.
function cleanPart(part, isFile) {
    let base = String(part);
    if (isFile) base = base.replace(/\.[a-z0-9]{2,5}$/i, ""); // extension
    base = base.replace(/[._ -]+$/, ""); // "ComfyUI_00014_" -> "ComfyUI_00014"
    base = base.replace(/[._-]?(?:frame|frm)[._-]?\d+$/i, ""); // _frame1001
    const stripped = base.replace(/[._-](?:\d{3,}|#+|%0?\d*d)$/i, ""); // .1001 _0001 .#### .%04d
    if (!CAMERA_PREFIX_RE.test(stripped)) base = stripped; // keep IMG_2013, DSC_0042 whole
    return base;
}

// Layer name from a loader's path: the folder the file sits in
// ("/renders/matte_fire/fire_####.exr" -> "matte_fire"). A folder path gives
// that folder ("/renders/Depth/" -> "Depth"). A file with no meaningful folder
// (straight in ComfyUI's input folder) gives its own name ("albedo.png").
function nameFromPath(value) {
    let v = String(value).trim().replace(/\s*\[(input|output|temp)\]$/i, "");
    const isUrl = /^[a-z]+:\/\//i.test(v);
    // Only URLs have ?query / #fragment; in file paths "#" is a frame pattern (####).
    if (isUrl) v = v.replace(/[?#].*$/, "").replace(/^[a-z]+:\/\/[^/]+/i, "");
    const parts = v.split(/[\\/]+/).filter((p) => p && !/^[a-z]:$/i.test(p));
    if (!parts.length) return "";
    const last = parts[parts.length - 1];
    const isFile = /\.[a-z0-9]{2,5}$/i.test(last);
    if (!isFile) return cleanPart(last, false);
    const parent = parts.length > 1 ? parts[parts.length - 2] : null;
    if (parent && !isUrl && !GENERIC_DIRS.has(parent.toLowerCase())) return cleanPart(parent, false);
    return cleanPart(last, true);
}

function fileNameOf(src) {
    for (const w of src.widgets ?? []) {
        if (!FILE_WIDGET_NAMES.has(String(w.name ?? "").toLowerCase())) continue;
        if (typeof w.value !== "string" || !/[a-z]/i.test(w.value)) continue;
        const name = slug(nameFromPath(w.value));
        if (name && name !== "none") return name;
    }
    return null;
}

// The node that really feeds this socket, looking past reroutes and simple
// image<->mask / video->frames conversions.
function upstream(node, inp) {
    const graph = node.graph;
    let link = getLink(graph, inp.link);
    let src = link && graph.getNodeById(link.origin_id);
    for (let hops = 0; src && PASS_THROUGH_RE.test(src.type ?? "") && hops < 20; hops++) {
        const linked = (src.inputs ?? []).find((i) => i.link != null);
        const next = linked ? getLink(graph, linked.link) : null;
        if (!next) break;
        link = next;
        src = graph.getNodeById(link.origin_id);
    }
    return src ?? null;
}

// Layer name = the loaded file's name, or null if no file loader feeds it.
function deriveName(node, g, inp) {
    const src = upstream(node, inp);
    const file = src && fileNameOf(src);
    if (!file) return null;
    return RESERVED.has(file) ? `${g.reservedFix}_${file}` : file;
}

// Give every connected "auto" socket its file name (kept unique).
function applyAutoNames(node) {
    let changed = false;
    const all = GROUPS.flatMap((g) => sockets(node, g).map((inp) => ({ g, inp, w: widgetFor(node, g, inp) })));
    for (const { g, inp, w } of all) {
        if (!w || !w.aovAuto || inp.link == null) continue;
        const wanted = deriveName(node, g, inp);
        if (!wanted) continue;
        const taken = new Set(all.filter((e) => e.w && e.w !== w).map((e) => String(e.w.value).toLowerCase()));
        const v = uniqueName(wanted, taken);
        if (w.value !== v) {
            w.value = v;
            changed = true;
        }
    }
    return changed;
}

// A test build briefly labelled sockets with the layer name ("+ pass",
// "depth (alpha)"); remove any such label saved in a workflow, but leave
// labels the user set themselves.
function clearGeneratedLabels(node) {
    let changed = false;
    for (const g of GROUPS) {
        for (const inp of sockets(node, g)) {
            if (inp.label == null) continue;
            const value = widgetFor(node, g, inp)?.value;
            if (inp.label === "+ pass" || inp.label === "+ alpha" || / \(alpha\)$/.test(inp.label) || inp.label === value) {
                delete inp.label;
                changed = true;
            }
        }
    }
    return changed;
}

// The pass / alpha sockets accept IMAGE and MASK, so ComfyUI draws them grey.
// Pass sockets keep that grey; extra alphas are coloured like the main alpha
// (MASK, green) using the current theme's colours. What they accept doesn't change.
const FALLBACK_COLORS = { IMAGE: "#64B5F6", MASK: "#81C784" };
function typeColors(type) {
    const c = app.canvas;
    const on = c?.getConnectedColor?.(type) ?? c?.default_connection_color_byType?.[type] ?? FALLBACK_COLORS[type];
    const off = c?.getDisconnectedColor?.(type) ?? c?.default_connection_color_byTypeOff?.[type] ?? on;
    return { on, off };
}

function applySlotColors(node) {
    let changed = false;
    for (const g of GROUPS) {
        if (!g.colorType) {
            // Default grey; drop colours a test build may have saved.
            for (const inp of sockets(node, g)) {
                if (inp.color_on != null || inp.color_off != null) {
                    delete inp.color_on;
                    delete inp.color_off;
                    changed = true;
                }
            }
            continue;
        }
        const { on, off } = typeColors(g.colorType);
        if (!on) continue;
        for (const inp of sockets(node, g)) {
            if (inp.color_on !== on || inp.color_off !== off) {
                inp.color_on = on;
                inp.color_off = off;
                changed = true;
            }
        }
    }
    return changed;
}

function refresh(node) {
    const changed = applyAutoNames(node) | clearGeneratedLabels(node) | applySlotColors(node);
    saveNames(node);
    if (changed) node.setDirtyCanvas?.(true, true);
    return !!changed;
}

// ---------------------------------------------------------------- structure

function removeWidget(node, w) {
    if (typeof node.removeWidget === "function") node.removeWidget(w);
    else {
        w.onRemove?.();
        node.widgets.splice(node.widgets.indexOf(w), 1);
    }
}

// Rebuild all name fields: one per socket, in GROUPS order.
function rebuildNameWidgets(node, namesByGroup, autosByGroup) {
    for (const w of (node.widgets ?? []).filter(isDynamicWidget)) removeWidget(node, w);
    GROUPS.forEach((g, gi) => {
        sockets(node, g).forEach((inp, k) => {
            const n = num(g.socketRe, inp.name);
            const w = node.addWidget("text", `${g.prefix}_${n}_name`, namesByGroup[gi][k] ?? g.defaultName(n), () => {
                // Typed a name -> keep it. Cleared the field -> back to the file name.
                w.aovAuto = String(w.value ?? "").trim() === "";
                refresh(node);
            });
            w.label = g.fieldLabel(n);
            w.aovAuto = autosByGroup?.[gi]?.[k] ?? true;
        });
    });
    saveNames(node);
}

function fitSize(node) {
    const size = node.computeSize?.();
    if (size) node.setSize([Math.max(node.size[0], size[0]), size[1]]);
    node.setDirtyCanvas?.(true, true);
}

function addSocket(node, g, n) {
    node.addInput(`${g.prefix}_${n}`, "*", { tooltip: g.tooltip });
}

// Names of the sockets this script places, in the wanted order.
function expectedTail(node) {
    const names = [];
    for (const item of LAYOUT) {
        if (item.single) names.push(item.single);
        else sockets(node, item.group).forEach((_, k) => names.push(`${item.group.prefix}_${k + item.group.first}`));
    }
    return names;
}

// Is the node already laid out as wanted? beauty first (from Python), then
// pass_1..N, alpha_1..M, extra_passes at the bottom, each group ending
// with one empty socket, one name field per socket, and nothing left over
// from older versions (a "plate" socket, v1 pass_N_name sockets).
function isTidy(node) {
    const ins = node.inputs ?? [];
    if (ins.some((i) => isNameSocket(i) || isLeftoverMain(node, i) || isLeftoverAlpha(i))) return false;
    for (const name of Object.keys(SINGLES)) if (ins.filter((i) => i.name === name).length !== 1) return false;
    for (const g of GROUPS) {
        const list = sockets(node, g);
        if (!list.length || list[list.length - 1].link != null) return false;
        if (list.slice(0, -1).some((i) => i.link == null)) return false;
        if (nameWidgets(node, g).length !== list.length) return false;
    }
    const expected = expectedTail(node);
    const tail = ins.slice(ins.length - expected.length).map((i) => i.name);
    return tail.length === expected.length && tail.every((name, k) => name === expected[k]);
}

// Lay the node out again: record every connection on the sockets this script
// owns, remove those sockets, add them back in order, and reconnect each one
// through ComfyUI's normal connect(). Sockets are never moved by hand: that
// desyncs links in the current ComfyUI frontend.
function relayout(node) {
    const graph = node.graph;
    const linkOf = (inp) => (inp?.link != null ? getLink(graph, inp.link) : null);

    const plan = GROUPS.map((g) => {
        const list = sockets(node, g);
        const last = list[list.length - 1];
        const trailingW = last && last.link == null ? widgetFor(node, g, last) : null;
        const trailingName = trailingW && !trailingW.aovAuto && trailingW.value ? trailingW.value : null;
        const kept = list
            .filter((inp) => inp.link != null)
            .map((inp) => {
                const w = widgetFor(node, g, inp);
                const name = w?.value ?? node.properties?.[g.prop]?.[num(g.socketRe, inp.name) - g.first] ?? null;
                return { link: linkOf(inp), name, auto: w ? !!w.aovAuto : isDefaultName(name), oldName: inp.name };
            })
            .filter((e) => e.link);
        return { g, kept, trailingName };
    });
    // Older versions: the main "alpha" input becomes alpha_1 (named from its file).
    const oldMainAlpha = linkOf(node.inputs.find(isLeftoverAlpha));
    if (oldMainAlpha) plan.find((p) => p.g === ALPHA).kept.unshift({ link: oldMainAlpha, name: null, auto: true, oldName: "alpha" });
    const singleLinks = {};
    for (const name of Object.keys(SINGLES)) singleLinks[name] = linkOf(node.inputs.find((i) => i.name === name));
    // Workflows saved while the main input was called "plate": move its link.
    const oldMainLink = hasMain(node) ? linkOf(node.inputs.find((i) => i.name === OLD_MAIN_INPUT)) : null;

    // Remove everything this script owns (plus leftovers), last first.
    for (let i = node.inputs.length - 1; i >= 0; i--) {
        const inp = node.inputs[i];
        if (!isDynamicSocket(inp) && !isNameSocket(inp) && !isSingle(inp) && !isLeftoverMain(node, inp) && !isLeftoverAlpha(inp))
            continue;
        if (inp.link != null) node.disconnectInput(i);
        node.removeInput(i);
    }

    // Add the sockets back in layout order and work out the names.
    const taken = new Set();
    const byGroup = new Map();
    for (const item of LAYOUT) {
        if (item.single) {
            const spec = SINGLES[item.single];
            node.addInput(item.single, spec.type, { tooltip: spec.tooltip });
            continue;
        }
        const { g, kept, trailingName } = plan.find((p) => p.g === item.group);
        const names = [];
        const autos = [];
        kept.forEach((e, k) => {
            const n = k + g.first;
            addSocket(node, g, n);
            let name = e.name;
            if (!name || name === e.oldName || (e.auto && isDefaultName(name))) name = g.defaultName(n);
            name = uniqueName(name, taken);
            taken.add(name.toLowerCase());
            names.push(name);
            autos.push(e.auto);
        });
        const n = kept.length + g.first;
        addSocket(node, g, n);
        const plain = `${g.prefix}_${n}`;
        const wanted = trailingName ?? (!taken.has(g.defaultName(n).toLowerCase()) ? g.defaultName(n) : plain);
        const trailing = uniqueName(wanted, taken);
        taken.add(trailing.toLowerCase());
        names.push(trailing);
        autos.push(trailingName == null);
        byGroup.set(g, { names, autos });
    }

    // Reconnect through the normal API.
    const reconnect = (link, socketName) => {
        const src = link && graph.getNodeById(link.origin_id);
        const slot = node.inputs.findIndex((i) => i.name === socketName);
        if (src && slot !== -1 && node.inputs[slot].link == null) src.connect(link.origin_slot, node, slot);
    };
    for (const { g, kept } of plan) kept.forEach((e, k) => reconnect(e.link, `${g.prefix}_${k + g.first}`));
    for (const [name, link] of Object.entries(singleLinks)) reconnect(link, name);
    reconnect(oldMainLink, MAIN_INPUT);

    rebuildNameWidgets(
        node,
        GROUPS.map((g) => byGroup.get(g).names),
        GROUPS.map((g) => byGroup.get(g).autos)
    );
}

function sync(node) {
    if (node.__aovBusy || !node.graph) return;
    node.__aovBusy = true;
    try {
        if (!isTidy(node)) {
            relayout(node);
            fitSize(node);
        }
        refresh(node);
    } finally {
        node.__aovBusy = false;
    }
}

// Live update: when a source changes (another file picked in a loader),
// refresh the names. A light check, twice a second, over the Writer nodes in
// the open graph (and the subgraph being viewed, if any).
function liveRefresh() {
    const graphs = new Set([app.graph, app.canvas?.graph].filter(Boolean));
    for (const graph of graphs) {
        for (const node of graph.nodes ?? graph._nodes ?? []) {
            if (node.type !== NODE_CLASS || node.__aovBusy || node.__aovConfiguring || !node.graph) continue;
            try {
                refresh(node);
            } catch (e) {
                console.warn("[AOV Writer] name refresh failed", e);
            }
        }
    }
}

app.registerExtension({
    name: "ComfyUI.AOVWriter.DynamicPasses",

    setup() {
        setInterval(liveRefresh, 500);
        // Warnings from the Python side (e.g. a matte that is completely black).
        api.addEventListener("aov_writer.warning", (event) => {
            for (const message of event.detail?.messages ?? []) {
                const toast = app.extensionManager?.toast;
                if (toast?.add) toast.add({ severity: "warn", summary: "AOV Writer", detail: message, life: 15000 });
                else console.warn("[AOV Writer]", message);
            }
        });
    },

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_CLASS) return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated?.apply(this, arguments);
            // Fresh node: beauty (from Python), pass_1, alpha_1, extra_passes. (When loading a workflow,
            // configure() replaces the inputs and onConfigure rebuilds the fields.)
            for (const item of LAYOUT) {
                if (item.single) {
                    if (!this.inputs.some((i) => i.name === item.single)) {
                        const spec = SINGLES[item.single];
                        this.addInput(item.single, spec.type, { tooltip: spec.tooltip });
                    }
                } else if (!sockets(this, item.group).length) addSocket(this, item.group, item.group.first);
            }
            rebuildNameWidgets(this, GROUPS.map((g) => [g.defaultName(g.first)]), GROUPS.map(() => [true]));
            applySlotColors(this);
            fitSize(this);
            return r;
        };

        // Don't react to the connection callbacks fired while a workflow loads.
        const configure = nodeType.prototype.configure;
        nodeType.prototype.configure = function () {
            this.__aovConfiguring = true;
            try {
                return configure.apply(this, arguments);
            } finally {
                this.__aovConfiguring = false;
            }
        };

        const onConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function (info) {
            const r = onConfigure?.apply(this, arguments);

            // Recover layer names: our properties first, then named values, then
            // (passes only) the positional list from v1 workflows, which had 4
            // fixed pass_1..pass_4 name fields right after the settings.
            // Read info, not this.properties: a fresh node pre-fills defaults.
            const staticCount = (this.widgets ?? []).filter(
                (w) => !isDynamicWidget(w) && w.options?.serialize !== false
            ).length;
            const named = info?.widgets_values_named;
            const positional = Array.isArray(info?.widgets_values) ? info.widgets_values : [];
            const namesByGroup = [];
            const autosByGroup = [];
            for (const g of GROUPS) {
                const props = info?.properties?.[g.prop];
                const autos = info?.properties?.[g.autoProp];
                const list = sockets(this, g);
                const names = list.map((inp, k) => {
                    const n = num(g.socketRe, inp.name);
                    const legacy = g.prefix === "pass" && !props ? positional[staticCount + n - 1] : undefined;
                    return (
                        props?.[k] ??
                        named?.[`${g.prefix}_${n}_name`] ??
                        (typeof legacy === "string" ? legacy : undefined) ??
                        g.defaultName(n)
                    );
                });
                namesByGroup.push(names);
                // Saved before file names existed: default names follow the file,
                // names the user typed are kept.
                // A default name (depth, matte_1, pass_5, alpha_3...) is never one the
                // user chose, even if an older build saved it as typed.
                autosByGroup.push(list.map((inp, k) => (autos ? !!autos[k] : false) || isDefaultName(names[k])));
            }
            // Build the name fields only after configure() has finished: while it
            // runs, ComfyUI re-applies saved widget values by position to any
            // field created, which would shuffle the names. Then tidy the layout.
            setTimeout(() => {
                rebuildNameWidgets(this, namesByGroup, autosByGroup);
                fitSize(this);
                sync(this);
            }, 0);
            return r;
        };

        const onConnectionsChange = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function (type, index, connected, linkInfo, slot) {
            const r = onConnectionsChange?.apply(this, arguments);
            if (this.__aovConfiguring || this.__aovBusy || type !== INPUT) return r;
            const inp = slot ?? this.inputs?.[index];
            if (inp && isDynamicSocket(inp)) {
                // Deferred: litegraph fires disconnect+connect when a link is moved.
                clearTimeout(this.__aovTimer);
                this.__aovTimer = setTimeout(() => sync(this), 0);
            }
            return r;
        };

        const onSerialize = nodeType.prototype.onSerialize;
        nodeType.prototype.onSerialize = function (o) {
            const r = onSerialize?.apply(this, arguments);
            saveNames(this);
            o.properties = { ...(o.properties ?? {}) };
            for (const g of GROUPS) {
                o.properties[g.prop] = this.properties[g.prop];
                o.properties[g.autoProp] = this.properties[g.autoProp];
            }
            return r;
        };
    },
});
