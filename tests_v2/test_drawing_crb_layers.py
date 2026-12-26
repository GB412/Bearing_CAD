"""Layer repair tests on synthetic DXF layouts, independent of CADImport."""

from pathlib import Path

import ezdxf
from ezdxf import disassemble
from ezdxf.tools.text_size import text_size
import pytest

from bearing_cad import drawing_crb_layers as crb
from bearing_cad.drawing_variables import DrawingDataError, bridge_values
from bearing_cad.drawing_preview import render_document_preview, render_svg_preview


def _report(**items):
    return {"schema_version": "robas.drawing.variables.v1",
            "variables": [{"name": k, "value": v} for k, v in items.items()]}


@pytest.mark.parametrize("configuration", ["NU", "NJ", "NF", "NUP"])
def test_only_reviewed_non_n_roller_layouts(configuration):
    assert crb.uses_crb_layout("rolling.cylindrical_roller", configuration)
    assert not crb.uses_crb_layout("rolling.cylindrical_roller", "N")
    assert not crb.uses_crb_layout("rolling.deep_groove_ball", configuration)
    with pytest.raises(DrawingDataError, match="Unreviewed"):
        crb.checked_template(Path(configuration + "-00.dwg"), "0" * 64)


def _fixture(tmp_path, monkeypatch, name, slots, examples, off=True):
    doc = ezdxf.new("R2000")
    for layer in ("2", "6", "90"):
        doc.layers.new(layer)
    if off:
        doc.layers.get("6").off()
    space = doc.modelspace()
    originals = []

    def add(label, layer, x, y=100, height=3.5, rotation=0):
        originals.append(label)
        space.add_text(label, dxfattribs={
            "layer": layer, "height": height, "rotation": rotation,
        }).set_placement((x, y))

    add("B", "2", 12)  # Section label, never a width.
    if name != "NUP-12":
        add("1", "2", 191, 20.5)
    if name == "NU-00":
        block = doc.blocks.new("A$C37D811A3")
        block.add_text("7", dxfattribs={"layer": "2"}).set_placement((-14, .5))
        space.add_blockref(block.name, (175, 20))
    for entry in slots:
        add(entry[0], "6", *entry[1:])
    for entry in examples:
        add(entry[0], "90", *entry[1:])
    path = tmp_path / "test.dxf"
    doc.saveas(path)
    monkeypatch.setitem(crb._TEMPLATES, name, ("synthetic", len(slots), len(examples)))
    return path, originals


@pytest.mark.parametrize("off", [True, False])
def test_assembly_replaces_sample_on_visible_layer_and_nested_page(tmp_path, monkeypatch, off):
    slots = [("Model", 20), ("B", 30), ("d", 40), ("Dd", 50), ("Z", 60),
             ("Lw", 70), ("Dw", 80), ("Company", 90), ("rs_r", 110, 100, 3.5, 90)]
    examples = [("4G32844H", 20), ("98.4", 30), ("220", 40), ("350", 50),
                ("3", 110, 100, 3.5, 90), ("+5", 108, 102, 2, 90),
                ("0", 110.5, 102, 2, 90)]
    path, originals = _fixture(tmp_path, monkeypatch, "NU-00", slots, examples, off)
    report = _report(model="NU1016", B_="36", d="80", Dd="136", Z="11",
                     Lw="24", Dw="16", COMPANY="试验", rs_r="1.5",
                     rs_r_Upper="+0.5", rs_r_Lower="-0.1")
    saved, evidence = crb.repair_crb_export(path, "NU-00", originals, bridge_values(report), 1, 4)
    assert not saved.audit().errors
    assert saved.layers.get("6").is_off() and not saved.layers.get("90").is_off()
    visible = {e.dxf.text: e for e in disassemble.recursive_decompose(saved.modelspace())
               if e.dxftype() == "TEXT" and not saved.layers.get(e.dxf.layer).is_off()}
    assert {"B", "NU1016", "36", "80", "136", "11", "24", "16", "1", "4"} <= visible.keys()
    assert not {"7", "Model", "4G32844H", "220", "350", "98.4", "+5"} & visible.keys()
    for limit in ("+0.5", "-0.1"):
        assert visible[limit].dxf.insert.y > 100 + text_size(visible["1.5"]).width
    assert evidence["resolved_slots"]["B_"] == 1
    assert evidence["resolved_slots"]["model"] == 1
    before = path.read_bytes()
    assert render_document_preview(saved, tmp_path / "reused.svg") == render_svg_preview(
        path, tmp_path / "fresh.svg")
    assert (tmp_path / "reused.svg").read_bytes() == (tmp_path / "fresh.svg").read_bytes()
    assert path.read_bytes() == before


def test_loose_rib_uses_confirmed_geometry_and_page_five(tmp_path, monkeypatch):
    slots = [("Model", 20), ("d0", 30), ("d2", 40), ("a_", 50),
             ("PT", 161, 20.5), ("PT12", 191, 20.5)]
    path, originals = _fixture(tmp_path, monkeypatch, "NUP-12", slots,
                               [("NF222", 20), ("110", 30), ("140.9", 40), ("6.5", 50)])
    report = crb.prepare_crb_layout(
        _report(model="NUP1008", d0=None, d2=None, a_=None, PT=None, PT12=None),
        dict(configuration="NUP", bore_d_mm=40, inner_rib_tip_d_mm=52, rib_width_mm=2), 5)
    crb.repair_crb_export(path, "NUP-12", originals, bridge_values(report), 5, 5)
    values = [e.dxf.text for e in ezdxf.readfile(path).modelspace().query('TEXT[layer=="90"]')]
    assert sorted(values) == sorted(["NUP1008", "40", "52", "2", "5", "5"])


def test_unknown_layout_or_incomplete_bridge_trace_rejected(tmp_path, monkeypatch):
    path, originals = _fixture(tmp_path, monkeypatch, "NU-02", [("Model", 20)], [("asdf", 20)])
    before = path.read_bytes()
    with pytest.raises(DrawingDataError, match="locate original"):
        crb.repair_crb_export(path, "NU-02", originals[:-1], [], 3, 4)
    with pytest.raises(DrawingDataError, match="missing required"):
        crb.repair_crb_export(path, "NU-02", originals, bridge_values(_report(model="NU1016")), 3, 4)
    assert path.read_bytes() == before
