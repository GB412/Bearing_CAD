"""Repair the annotation layers of the reviewed NU, NJ, NF and NUP DWGs.

These layouts carry the variable slots on layer 6 and a *previous bearing*
on layer 90. N-02 and N-06, shared with N, instead have live slots on 90.
Only the per-job DXF is edited. Never infer a layer convention from a file
name alone, or replace matching numbers in a different part of the sheet.
"""
from __future__ import annotations

from collections import Counter
from math import cos, radians, sin
from pathlib import Path

import ezdxf
from ezdxf.addons.drawing import RenderContext
from ezdxf.lldxf.encoding import decode_dxf_unicode, decode_mif_to_unicode
from ezdxf.tools.text_size import text_size

from .drawing_legacy_dimensions import overlay, text
from .drawing_variables import DrawingDataError


LAYOUT_VERSION = "robas.crb-visible-annotations.v3"

# Original DWG SHA-256, number of modelspace TEXT objects on layers 6 and 90.
# A replacement resource must be inspected before assuming this layout.
_TEMPLATES = {
    "NU-00": ("c5a6732ebaf1fcf5d8733ccc574b3234f2e0dc0047c450979d18885a206340ff", 49, 63),
    "NU-01": ("7ee7db4738103846584bc0f9f0a79934569a188ee1a89b3cee6c0b8bd4f1c170", 41, 59),
    "NU-02": ("3ef7be0b0de36c60c1b12670dcb54782e066a9084bda33cb6644d5e8b5abdc9f", 34, 46),
    "NJ-00": ("f51beda734444317a3970ccaf890c5f4cbb05fdd39cecee37a6c25b1e4b047a9", 53, 74),
    "NJ-02": ("06fd7957fd2e3902eddeb07f657ea1014a7e772aa023bd37ae8ca8916942707e", 46, 70),
    "NF-00": ("a80ce695e586bbda9ccbe3639fdf511665fff4fc770dcc156e644446d201f08c", 49, 62),
    "NF-01": ("71c835c344f77de8c5b90b1aa8044f2ad8d6463b2f10e46abbef9ca8dea1ec59", 46, 68),
    "NUP-00": ("ebcefa9b8e022cce656a5da5daea6d2385c818c75724314b52fe455c96ee54a6", 56, 79),
    "NUP-02": ("caacfd5a90add1122b9f2181a682d9b93938d7ea94277b7c599d67768f74549b", 43, 63),
    "NUP-12": ("34c220f27cb28ef8ef6cdaabbfb3486a8980a964b5436c6a8e13f4a93a77417d", 25, 41),
    "N-02": ("a5e64f95f33cc4720a5780ea4c40034ef19fc6fad21891b4f4019de7dfcb0b4c", 42, 66),
    "N-06": ("a292688f27de57e699e4b09e091a71b375610cc8f372772bbf1a749897313c5f", 31, 45),
}

# These aliases are confined to live slots, e.g. B on layer 2 is a section
# label, not the bearing width. Do not case-fold d/D or arbitrary variables.
_ALIASES = {
    "Model": "model", "Company": "COMPANY", "B": "B_", "ZVcs": "ZVCs",
    "ZKia": "Zkia", "ZKea": "Zkea", "SDe": "Sde", "VDep": "Vdep", "wn": "Wn",
}
_REQUIRED = {
    "00": {"model", "d", "Dd", "B_", "Dw", "Lw", "Z"},
    "01": {"model", "Dd", "B_"},
    "02": {"model", "d", "B_"},
    "06": {"model", "Z"},
    "12": {"model", "d0", "d2", "a_"},
}


def uses_crb_layout(bearing_type: str, configuration: str | None) -> bool:
    return bearing_type == "rolling.cylindrical_roller" and configuration in {
        "NU", "NJ", "NF", "NUP"}


def checked_template(template: Path, digest: str) -> str:
    name = template.stem.upper()
    if name not in _TEMPLATES or _TEMPLATES[name][0] != digest:
        raise DrawingDataError(f"Unreviewed CRB drawing template: {template.name}")
    return name


def prepare_crb_layout(report: dict, parameters: dict, page_count: int) -> dict:
    pages = {"PT": str(page_count)}
    if parameters["configuration"] == "NUP":
        pages["PT12"] = str(page_count)
        # The detachable annulus in cylindrical_roller.py is defined by
        # these three dimensions. d0 is also used by the assembly drawing.
        report = overlay(report, {
            "d0": text(parameters["bore_d_mm"]),
            "d2": text(parameters["inner_rib_tip_d_mm"]),
            "a_": text(parameters["rib_width_mm"]),
        }, "confirmed_nup_rib_geometry")
    return overlay(report, pages, "drawing_bundle_pages")


def _slot_keys(document, originals: list, name: str):
    """CADImport returns CurrentLayout TEXT strings in the exported order."""
    entities = list(document.modelspace().query("TEXT"))
    if not isinstance(originals, list) or len(originals) != len(entities):
        raise DrawingDataError(f"{name}: cannot locate original CRB text slots")
    layers = {"6": [], "90": []}
    for entity, original in zip(entities, originals):
        if entity.dxf.layer in layers:
            layers[entity.dxf.layer].append((entity, original))
    _, slot_count, printed_count = _TEMPLATES[name]
    if (len(layers["6"]), len(layers["90"])) != (slot_count, printed_count):
        raise DrawingDataError(f"{name}: unexpected CRB annotation layout")
    return layers["6"], layers["90"]


def _replace_samples(space, slots, printed):
    """Remove every example on 90, retaining only empty tolerance positions.

    The reviewed sample strings have two 2 mm deviation texts immediately
    after the nominal dimension. Their own layer-6 slot has the same anchor
    as that dimension. Keep the placement but never reuse an old deviation.
    """
    anchors = {entity.dxf.insert: (entity, key) for entity, key in slots}
    result = list(slots)
    deviations = []
    for entity, _ in slots:
        entity.dxf.layer = "90"
    i = 0
    while i < len(printed):
        nominal = printed[i][0]
        if nominal.dxf.height == 2:
            raise DrawingDataError("Unexpected standalone CRB deviation")
        i += 1
        if i < len(printed) and printed[i][0].dxf.height == 2:
            if nominal.dxf.insert not in anchors or i + 1 >= len(printed):
                raise DrawingDataError("Unpaired CRB tolerance annotation")
            source, key = anchors[nominal.dxf.insert]
            upper, lower = printed[i][0], printed[i + 1][0]
            delta = upper.dxf.insert - lower.dxf.insert
            angle = radians(nominal.dxf.rotation)
            if (lower.dxf.height != 2 or
                    abs(delta.y*cos(angle) - delta.x*sin(angle) - 2.5) > .01):
                raise DrawingDataError("Unexpected CRB deviation positions")
            result.extend(((upper, key + "_Upper"), (lower, key + "_Lower")))
            deviations.append((source, upper, lower))
            i += 2
        space.delete_entity(nominal)
    return result, deviations


def _space_deviations(groups):
    """Allow for the live value being wider than the example, also at 90°."""
    for nominal, upper, lower in groups:
        if not nominal.dxf.text:
            continue
        angle = radians(nominal.dxf.rotation)
        dx, dy = cos(angle), sin(angle)
        clearance = text_size(nominal).width + 0.5
        for label in (upper, lower):
            if label.is_alive and label.dxf.text:
                offset = label.dxf.insert - nominal.dxf.insert
                shift = clearance - offset.x * dx - offset.y * dy
                if shift > 0:
                    label.translate(shift * dx, shift * dy, 0)


def _pagination(space, name: str, page: int, total: int):
    """Only the cells between 共…页 and 第…页, never the part-number cells."""
    if name == "NU-00":
        # The total page count here is an INSERT containing one TEXT.
        # Flatten just that instance, without changing other block uses.
        cells = space.query('INSERT[name=="A$C37D811A3"]')
        if len(cells) != 1 or len(cells[0].explode()) != 1:
            raise DrawingDataError("Unexpected NU-00 page block")
    cells = [e for e in space.query("TEXT") if e.dxf.layer in {"2", "90"}
             and 20 <= e.dxf.insert.y <= 21]
    pages = [e for e in cells if 189 <= e.dxf.insert.x <= 192]
    totals = [e for e in cells if 160 <= e.dxf.insert.x <= 162]
    if len(pages) != 1 or len(totals) != 1:
        raise DrawingDataError("Unexpected CRB drawing page cells")
    pages[0].dxf.text = str(page)
    totals[0].dxf.text = str(total)
    return pages[0], totals[0]


def _decoded(value):
    return decode_dxf_unicode(decode_mif_to_unicode(value))


def repair_crb_export(output: Path, name: str, originals: list, rows: list[dict],
                      page: int, total: int) -> tuple[ezdxf.document.Drawing, dict]:
    """Publish one set of current annotations and verify the saved DXF."""
    document = ezdxf.readfile(output)
    space = document.modelspace()
    slots, printed = _slot_keys(document, originals, name)
    shared = name in {"N-02", "N-06"}
    if shared:
        live = printed
        deviations = []
        for entity, _ in slots:  # redundant, mismatched copy of the live slots
            space.delete_entity(entity)
    else:
        live, deviations = _replace_samples(space, slots, printed)
    document.layers.get("6").off()
    layer = document.layers.get("90")
    layer.on()
    layer.thaw()

    values = {row["name"]: row["value"] for row in rows}
    used = Counter()
    expected = {}
    for entity, original in live:
        key = _ALIASES.get(original, original)
        # d0, dia and De have no separate source upper/lower values. N-02
        # also has a second set of unused deviation positions ending in 1.
        if key not in values and (key in {"d0_Upper", "d0_Lower", "dia_Upper",
                                          "dia_Lower", "De_Upper", "De_Lower"} or
                                  (shared and key.endswith(("_Upper1", "_Lower1")))):
            space.delete_entity(entity)
            continue
        if key not in values:
            raise DrawingDataError(f"{name}: unrecognized CRB text slot {key}")
        used[key] += 1
        value = values[key]
        if _decoded(entity.dxf.text) != value:
            # AC1015 uses a single-byte code page. ezdxf's preview decoder
            # expects uppercase hexadecimal in Unicode escape sequences.
            entity.dxf.text = "".join(c if c.isascii() else f"\\U+{ord(c):04X}"
                                      for c in value)
        if value:
            expected[entity.dxf.handle] = value

    # NUP has a separate loose flange. Its inner ring template has E and
    # no overall B slot. Do not put the assembly width on that part.
    required = ({"model", "d", "E"} if name == "NUP-02"
                else _REQUIRED[name.split("-")[1]])
    if any(not used[key] or not values[key].strip() for key in required):
        raise DrawingDataError(f"{name}: missing required CRB dimensions or model")
    _space_deviations(deviations)
    current, count = _pagination(space, name, page, total)
    expected[current.dxf.handle] = str(page)
    expected[count.dxf.handle] = str(total)
    document.save()

    # Check the actual deliverable with the same visibility rules as SVG.
    saved = ezdxf.readfile(output)
    context = RenderContext(saved)
    anchors = set()
    for handle, value in expected.items():
        entity = saved.entitydb.get(handle)
        if (entity is None or not context.resolve_all(entity).is_visible
                or _decoded(entity.dxf.text) != value):
            raise DrawingDataError(f"{name}: invisible or changed CRB annotation")
        if entity.dxf.insert in anchors:
            raise DrawingDataError(f"{name}: overlapping CRB annotations")
        anchors.add(entity.dxf.insert)
    return saved, {"version": LAYOUT_VERSION, "source_layer": "90" if shared else "6",
                   "visible_layer": "90", "page": page, "page_count": total,
                   "verified_text_count": len(expected), "resolved_slots": dict(used)}
