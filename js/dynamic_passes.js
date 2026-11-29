// Comfy2Nuke Relight: auto-growing pass sockets for the Multilayer EXR Writer.
//
// The node always shows exactly one empty "pass_N" socket at the bottom.
// Connect it and a new empty one appears. Disconnect a pass and it is removed,
// and the remaining passes are renumbered (their layer names travel with them).
// Every pass_N socket has a matching "pass_N_name" text field, which is what
// the EXR layer will be called in Nuke.
//
// The Python side (nodes.py, FlexibleOptionalInputs) accepts any pass_N /
// pass_N_name pair, so there is no upper limit.

import { app } from "../../scripts/app.js";

const NODE_CLASS = "MLEXR_Writer";
const DEFAULT_NAMES = ["depth", "normal", "matte_1", "matte_2"]; // keep in sync with nodes.py
const PASS_RE = /^pass_(\d+)$/;
const NAME_RE = /^pass_(\d+)_name$/;
const PROP = "c2n_pass_names"; // names by position, survives save/load and renumbering
const INPUT = 1; // LiteGraph.INPUT

const defaultName = (i) => (i <= DEFAULT_NAMES.length ? DEFAULT_NAMES[i - 1] : `pass_${i}`);
const passInputs = (node) => (node.inputs ?? []).filter((inp) => PASS_RE.test(inp.name));
const nameWidgets = (node) => (node.widgets ?? []).filter((w) => NAME_RE.test(w.name));
const findNameWidget = (node, i) => (node.widgets ?? []).find((w) => w.name === `pass_${i}_name`);

function saveNames(node) {
    const names = [];
    for (const w of nameWidgets(node)) names[Number(w.name.match(NAME_RE)[1]) - 1] = w.value;
    node.properties ??= {};
    node.properties[PROP] = names.map((v, k) => v ?? defaultName(k + 1));
}

function uniqueName(wanted, taken) {
    if (!taken.has(wanted.toLowerCase())) return wanted;
    let k = 2;
    while (taken.has(`${wanted}_${k}`.toLowerCase())) k++;
    return `${wanted}_${k}`;
}

function removeWidget(node, w) {
    if (typeof node.removeWidget === "function") node.removeWidget(w);
    else {
        w.onRemove?.();
        node.widgets.splice(node.widgets.indexOf(w), 1);
    }
}

// Rebuild the pass_N_name fields so there is one per pass_N socket, in order.
function rebuildNameWidgets(node, names) {
    for (const w of nameWidgets(node)) removeWidget(node, w);
    passInputs(node).forEach((inp, k) => {
        const i = k + 1;
        const w = node.addWidget("text", `pass_${i}_name`, names[k] ?? defaultName(i), () => saveNames(node));
        w.label = `pass_${i} layer name`;
    });
    saveNames(node);
}

function fitSize(node) {
    const size = node.computeSize?.();
    if (size) node.setSize([Math.max(node.size[0], size[0]), size[1]]);
    node.setDirtyCanvas?.(true, true);
}

// Normalise: keep every connected pass (in order), drop the empty ones,
// renumber, then add exactly one empty socket at the end.
function sync(node) {
    if (node.__c2nBusy || !node.graph) return;
    node.__c2nBusy = true;
    try {
        const current = passInputs(node);
        const nameOf = (inp) => {
            const i = Number(inp.name.match(PASS_RE)[1]);
            return findNameWidget(node, i)?.value ?? node.properties?.[PROP]?.[i - 1] ?? defaultName(i);
        };

        // Keep a custom name the user typed into the trailing empty slot.
        const last = current[current.length - 1];
        let trailingName = null;
        if (last && last.link == null) {
            const i = Number(last.name.match(PASS_RE)[1]);
            const v = nameOf(last);
            if (v && v !== defaultName(i)) trailingName = v;
        }

        const kept = current.filter((inp) => inp.link != null).map((inp) => ({ inp, name: nameOf(inp) }));

        // Already normalised? (common case: user just typed, or reconnected a link)
        const normal =
            current.length === kept.length + 1 &&
            last.link == null &&
            current.every((inp, k) => inp.name === `pass_${k + 1}`) &&
            nameWidgets(node).length === current.length;
        if (normal) return;

        // Remove empty pass sockets, highest slot first so indices stay valid.
        const empties = current.filter((inp) => inp.link == null);
        for (const inp of empties.reverse()) node.removeInput(node.inputs.indexOf(inp));

        kept.forEach((e, k) => {
            const { inp } = e;
            // Auto names ("pass_6") follow the socket's new number; real names stay.
            if (e.name === inp.name) e.name = defaultName(k + 1);
            inp.name = `pass_${k + 1}`;
            if ("localized_name" in inp) inp.localized_name = inp.name;
        });

        const n = kept.length + 1;
        node.addInput(`pass_${n}`, "*", { tooltip: "IMAGE (-> name.R/G/B) or MASK (-> name.alpha). Connect to add another pass." });

        const taken = new Set(kept.map((e) => String(e.name).toLowerCase()));
        const names = kept.map((e) => e.name);
        names.push(trailingName ?? uniqueName(defaultName(n), taken));

        rebuildNameWidgets(node, names);
        fitSize(node);
    } finally {
        node.__c2nBusy = false;
    }
}

app.registerExtension({
    name: "Comfy2Nuke.Relight.DynamicPasses",

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_CLASS) return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated?.apply(this, arguments);
            // Fresh node: start with pass_1. (When loading a workflow, configure()
            // replaces the inputs and onConfigure rebuilds the fields.)
            if (!passInputs(this).length) {
                this.addInput("pass_1", "*", { tooltip: "IMAGE (-> name.R/G/B) or MASK (-> name.alpha). Connect to add another pass." });
                rebuildNameWidgets(this, [defaultName(1)]);
                fitSize(this);
            }
            return r;
        };

        // Don't react to the connection callbacks fired while a workflow loads.
        const configure = nodeType.prototype.configure;
        nodeType.prototype.configure = function () {
            this.__c2nConfiguring = true;
            try {
                return configure.apply(this, arguments);
            } finally {
                this.__c2nConfiguring = false;
            }
        };

        const onConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function (info) {
            const r = onConfigure?.apply(this, arguments);

            // Recover layer names: our property first (new saves), then named
            // values, then the positional list (workflows saved by v1, which
            // had 4 fixed pass_1..pass_4 name fields after the 5 settings).
            const staticCount = (this.widgets ?? []).filter(
                (w) => !NAME_RE.test(w.name) && w.options?.serialize !== false
            ).length;
            const props = info?.properties?.[PROP];
            const named = info?.widgets_values_named;
            const positional = Array.isArray(info?.widgets_values) ? info.widgets_values : [];
            const names = passInputs(this).map((inp, k) => {
                const i = Number(inp.name.match(PASS_RE)[1]);
                return (
                    props?.[k] ??
                    named?.[`pass_${i}_name`] ??
                    (typeof positional[staticCount + i - 1] === "string" ? positional[staticCount + i - 1] : undefined) ??
                    defaultName(i)
                );
            });
            rebuildNameWidgets(this, names);
            fitSize(this);

            // Structural clean-up (e.g. v1 workflows with 4 fixed sockets) once
            // the whole graph, including its links, has finished loading.
            setTimeout(() => sync(this), 0);
            return r;
        };

        const onConnectionsChange = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function (type, index, connected, linkInfo, slot) {
            const r = onConnectionsChange?.apply(this, arguments);
            if (this.__c2nConfiguring || type !== INPUT) return r;
            const inp = slot ?? this.inputs?.[index];
            if (inp && PASS_RE.test(inp.name)) {
                // Defer: litegraph fires disconnect+connect when a link is moved.
                clearTimeout(this.__c2nTimer);
                this.__c2nTimer = setTimeout(() => sync(this), 0);
            }
            return r;
        };

        const onSerialize = nodeType.prototype.onSerialize;
        nodeType.prototype.onSerialize = function (o) {
            const r = onSerialize?.apply(this, arguments);
            saveNames(this);
            o.properties = { ...(o.properties ?? {}), [PROP]: this.properties[PROP] };
            return r;
        };
    },
});
