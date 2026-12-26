"""A real two-half/hemisphere-rivet assembly inspired by RoBAS StampingCage."""
from __future__ import annotations
import json
import math
import tempfile
import unittest
from pathlib import Path

import cadquery as cq

from bearing_cad.contracts import ContractError, parse_request
from bearing_cad.deep_groove import build_deep_groove
from bearing_cad.artifacts import generate_bundle, verify_bundle
from bearing_cad.geometry_checks import inspect_solid, interference_volume
from test_contracts import deep_request


def stamping_request(scale=1):
    data = deep_request()
    for key, value in list(data["parameters"].items()):
        if key != "ball_count":
            data["parameters"][key] = value * scale
    data["cage"] = {
        "kind": "stamping_double_half",
        "inner_d_mm": 48 * scale,
        "outside_d_mm": 60 * scale,
        "width_mm": 11.5 * scale,
        "pocket_clearance_mm": .15 * scale,
        "board_thickness_mm": .7 * scale,
        "rivet_shaft_d_mm": 1.0 * scale,
        "rivet_head_d_mm": 1.6 * scale,
        "rivet_hole_clearance_mm": .05 * scale,
    }
    return data


class StampingCageTests(unittest.TestCase):
    def test_split_halves_and_rivets_are_real_separate_solids(self):
        for scale in (.75, 1., 1.5):
            with self.subTest(scale=scale):
                model = build_deep_groove(parse_request(stamping_request(scale)))
                self.assertEqual(len(model.instances), 26)
                self.assertEqual(len(model.components), 6)
                shapes = {x.component_id: x.shape for x in model.components}
                self.assertEqual(set(shapes), {"inner_ring","outer_ring","ball",
                                               "cage_upper","cage_lower","rivet"})
                self.assertTrue(all(inspect_solid(s).valid for s in shapes.values()))
                self.assertLess(interference_volume(shapes["cage_upper"],shapes["cage_lower"]),1e-6)
                ball_locations = [x.translation_mm for x in model.instances if x.component_id=="ball"]
                rivet_locations = [x.translation_mm for x in model.instances if x.component_id=="rivet"]
                self.assertEqual(len(ball_locations),11)
                self.assertEqual(len(rivet_locations),11)
                self.assertNotEqual(set(ball_locations),set(rivet_locations))
                self.assertAlmostEqual(math.hypot(*rivet_locations[0][:2]),27*scale,places=7)
                self.assertLess(interference_volume(shapes["rivet"].translate(rivet_locations[0]),
                                                     shapes["ball"].translate(ball_locations[0])),1e-6)
                for name in ("cage_upper","cage_lower"):
                    self.assertLess(interference_volume(shapes[name],shapes["inner_ring"]),1e-6)
                    self.assertLess(interference_volume(shapes[name],shapes["outer_ring"]),1e-6)

    def test_step_manifest_roundtrip_and_legacy_compatibility(self):
        with tempfile.TemporaryDirectory() as root:
            old = generate_bundle(parse_request(deep_request()), Path(root))
            for width in (11.5, 13.0):
                with self.subTest(width=width):
                    data = stamping_request()
                    data["cage"]["width_mm"] = width
                    request = parse_request(data)
                    bundle = generate_bundle(request, Path(root))
                    manifest = verify_bundle(bundle)
                    self.assertEqual(manifest["completeness"], "STAMPING_DOUBLE_HALF")
                    self.assertEqual(len(manifest["instances"]), 26)
                    for p in ("cage_upper.stl", "cage_lower.stl", "rivet.stl"):
                        self.assertIn(p, manifest["files"])
                    solids = cq.importers.importStep(str(bundle / "bearing_assembly.step")).solids().vals()
                    self.assertEqual(len(solids), 26)
                    self.assertTrue(all(s.isValid() for s in solids))
                    # STEP readers can reorder solids. Use the audited 1:1
                    # mapping, then measure the imported geometry itself.
                    quality = json.loads((bundle / "geometry_quality.json").read_text(encoding="utf-8"))
                    parts = {
                        row["instance_id"]: solids[row["imported_solid_index"]]
                        for row in quality["step_roundtrip"]["per_instance_metrics"]
                    }
                    upper, lower = parts["cage_upper"], parts["cage_lower"]
                    self.assertAlmostEqual(upper.BoundingBox().zmax, width / 2, places=5)
                    self.assertAlmostEqual(lower.BoundingBox().zmin, -width / 2, places=5)
                    for half in (upper, lower):
                        self.assertAlmostEqual(half.distance(parts["ball_001"]),
                                               request.cage.pocket_clearance_mm, places=5)
                        self.assertAlmostEqual(half.distance(parts["rivet_001"]), 0, places=5)
                    self.assertEqual(bundle, generate_bundle(request, Path(root)))
                    self.assertNotEqual(bundle, old)

    def test_rivet_head_must_retain_both_halves(self):
        for clearance in (.3, .5):
            with self.subTest(clearance=clearance):
                data = stamping_request()
                # 1 mm shaft, 1.6 mm head: both an equal and a larger
                # clearance hole allow the head to pass through.
                data["cage"]["rivet_hole_clearance_mm"] = clearance
                with self.assertRaises(ContractError) as ctx:
                    build_deep_groove(parse_request(data))
                self.assertEqual(ctx.exception.error_code, "PARAMETER_INVALID")
                self.assertEqual(ctx.exception.field_path, "/cage/rivet_hole_clearance_mm")

    def test_reject_thin_rivets_and_bad_cage_geometry(self):
        changes=({"inner_d_mm":46},{"outside_d_mm":62},{"width_mm":9},{"width_mm":16},
                 {"pocket_clearance_mm":1},{"rivet_head_d_mm":.5},
                 {"rivet_head_d_mm":7},{"kind":"not_existing"})
        for update in changes:
            with self.subTest(update=update):
                data=stamping_request();data["cage"].update(update)
                with self.assertRaises(ContractError):
                    build_deep_groove(parse_request(data))
