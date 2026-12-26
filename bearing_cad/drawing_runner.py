"""Invoke the original RoBAS DWG-template replacement workflow on Windows.

Does NOT derive geometry, infer tolerances, or reconstruct a drawing with OCCT.
This code only publishes outputs after all supplied variables and genuine
CADImport DXF exports have passed independent DXF verification.
"""
from __future__ import annotations

from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import tempfile

import ezdxf
from .drawing_preview import render_document_preview
from .drawing_crb_layers import (
    LAYOUT_VERSION, checked_template, prepare_crb_layout, repair_crb_export,
    uses_crb_layout,
)

from .drawing_variables import prepare_variables, bridge_values, restore_checked_values
from .drawing_legacy_technical import technical_condition_rows, apply_technical_conditions
from .drawing_legacy_chamfer import apply_robas_chamfer
from .drawing_legacy_dimensions import apply_deep_groove_dimensions, apply_angular_contact_dimensions
from .drawing_legacy_roller import apply_cylindrical_roller_dimensions
from .drawing_legacy_ratings import apply_robas_loads
from .drawing_standard_fill import apply_robas_drawing_standards
from .drawing_legacy_design import derive_dgb_drawing_values
from .drawing_legacy_acb_cage import derive_acb_cage_drawing_values
from .drawing_legacy_acb_race import derive_acb_race_drawing_values
from .drawing_legacy_crb_source import derive_crb_source_drawing_values
from .contracts import CageSpec
from .drawing_diagnostics import (
    sheet_variable_diagnostics, bundle_variable_diagnostics,
    suspected_unmapped_dxf_tokens,
)
from .drawing_consistency import (
    audit_drawing_design, effective_drawing_model, explicit_legacy_override_audit,
)

SHEETS = ("assembly", "outer_ring", "inner_ring", "cage")
SHEETS_NUP = (*SHEETS, "loose_rib")
TEMPLATES = {
    "rolling.deep_groove_ball": ("深沟球DWG",
        ("0_00KS.DWG", "0_01KS.DWG", "0_02.DWG", "0_07.DWG")),
    "rolling.angular_contact_ball": ("角接触DWG",
        ("6_00_ZDSTW.dwg", "6_01SK.DWG", "6_02SK.DWG", "6_07_ZDST.dwg")),
    "rolling.cylindrical_roller:N": ("单列圆柱DWG",
        ("N-00.dwg", "N-01.dwg", "N-02.dwg", "N-06.dwg")),
    # These are source-file-backed composition candidates, NOT an original
    # FrmMain.cs switch (that entry only selects N). A Windows CAD/AutoCAD
    # review must confirm shared drawings and the NUP loose-rib designation.
    "rolling.cylindrical_roller:NU": ("单列圆柱DWG",
        ("NU-00.dwg", "NU-01.dwg", "NU-02.dwg", "N-06.dwg")),
    "rolling.cylindrical_roller:NJ": ("单列圆柱DWG",
        ("NJ-00.dwg", "NU-01.dwg", "NJ-02.dwg", "N-06.dwg")),
    "rolling.cylindrical_roller:NF": ("单列圆柱DWG",
        ("NF-00.dwg", "NF-01.dwg", "N-02.dwg", "N-06.dwg")),
    "rolling.cylindrical_roller:NUP": ("单列圆柱DWG",
        ("NUP-00.dwg", "NU-01.dwg", "NUP-02.dwg", "N-06.dwg", "NUP-12.dwg")),
}


class DrawingExportError(RuntimeError):
    pass


def _drawing_cache_markers(bearing_type: str, evidence: dict | None) -> dict:
    """Retain each family's cache identity even if rounded drawing text agrees."""
    markers: dict[str, object] = {"robas_standard_lookup_getter": "bearing-diameter.v2"}
    if bearing_type == "rolling.deep_groove_ball":
        source = evidence or {}
        markers["dgb_shoulder_source_audit"] = {
            "source_mm": source.get("original_source_shoulder_mm", {}),
            "matches_cad": source.get("original_source_shoulder_matches_cad", {}),
        }
    elif bearing_type == "rolling.angular_contact_ball":
        markers["acb_cage_getter_precision"] = "robas.public-getters.v1"
    elif bearing_type == "rolling.cylindrical_roller":
        markers["crb_drawing_getter_parity"] = "robas.crb-public-getters.v1"
    else:
        return {}
    return markers


def _digest(file: Path) -> str:
    h = sha256()
    with file.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _sheet_views(bearing_type: str | None, configuration: str | None) -> tuple[str, ...]:
    if bearing_type == "rolling.cylindrical_roller" and configuration == "NUP":
        return SHEETS_NUP
    return SHEETS


def verify_drawing_bundle(folder: Path, expected_key: str | None = None) -> dict:
    """Verify a complete previously exported RoBAS DXF bundle."""
    folder = Path(folder)
    manifest = json.loads((folder / "drawing_manifest.json").read_text(encoding="utf-8"))
    if manifest.get("schema_version") != "robas.drawing.bundle.v1":
        raise DrawingExportError("Unsupported RoBAS drawing manifest")
    if expected_key is not None and manifest.get("bundle_key") != expected_key:
        raise DrawingExportError("RoBAS drawing cache identity mismatch")
    sheets = manifest.get("sheets")
    if not isinstance(sheets, list) or any(not isinstance(sheet, dict) for sheet in sheets):
        raise DrawingExportError("Incomplete RoBAS drawing manifest")
    target_views = _sheet_views(manifest.get("bearing_type"), manifest.get("configuration"))
    if tuple(sheet.get("view") for sheet in sheets) != target_views:
        raise DrawingExportError("Unexpected drawing-sheet order")
    for sheet in sheets:
        name = sheet.get("file")
        if name != sheet["view"] + ".dxf":
            raise DrawingExportError("DXF filename does not match its view")
        path = folder / name
        if path.is_symlink() or not path.is_file() or path.stat().st_size != sheet.get("size_bytes"):
            raise DrawingExportError("Missing or modified DXF: " + name)
        if _digest(path) != sheet.get("sha256"):
            raise DrawingExportError("DXF checksum mismatch: " + name)
        preview_name = sheet.get("preview_file")
        if preview_name:
            if preview_name != sheet["view"] + ".svg":
                raise DrawingExportError("SVG filename does not match its view")
            preview = folder / preview_name
            if (preview.is_symlink() or
                    not preview.is_file() or
                    preview.stat().st_size != sheet.get("preview_size_bytes") or
                    _digest(preview) != sheet.get("preview_sha256")):
                raise DrawingExportError("Missing or modified SVG preview: " + name)
    return manifest


def resolve_templates(resources: Path, bearing_type: str, configuration: str | None = None):
    kind = bearing_type
    if bearing_type == "rolling.cylindrical_roller":
        kind += ":" + (configuration or "")
    if kind not in TEMPLATES:
        raise DrawingExportError(f"No confirmed original RoBAS drawing templates for {kind}")
    subdir, names = TEMPLATES[kind]
    base = Path(resources) / "Resource" / "哑图" / subdir
    available = {file.name.casefold(): file for file in base.iterdir()} if base.is_dir() else {}
    selected = []
    invalid = []
    for name in names:
        match = available.get(name.casefold())
        if match is not None and not match.is_symlink() and match.is_file():
            with match.open("rb") as stream:
                if stream.read(6) in {b"AC1015", b"AC1021", b"AC1027"}:
                    selected.append(match)
                    continue
        invalid.append(name)
    if invalid:
        raise DrawingExportError(
            f"Missing or unsupported original DWG template: {base} ({', '.join(invalid)})")
    return tuple(selected)


def generate_drawing_bundle(*, resources: Path, bridge: Path, output_root: Path,
                            bearing_type: str, parameters: dict,
                            request_hash: str, model: str | None = None,
                            accuracy_class: str | None = None,
                            checked_values: dict[str, str] | None = None,
                            configuration: str | None = None,
                            diameter_series: str | None = None,
                            radial_clearance_group: str | None = None,
                            chamfer1_mm: float | None = None,
                            chamfer2_mm: float | None = None,
                            legacy_values: dict | None = None,
                            cage: CageSpec | None = None) -> Path:
    """Produce a RoBAS drawing bundle, including the loose rib for NUP.

    Empty SQLite variables become blank text as in original ChangeCADTexts.
    No independent 2D-vs-3D outline check or full-table completeness gate.
    The Windows CADImport real-DWG runtime remains mandatory.
    """
    templates = resolve_templates(resources, bearing_type, configuration)
    views = _sheet_views(bearing_type, configuration)
    if len(templates) != len(views):
        raise DrawingExportError("Selected template set has an incorrect number of sheets")
    if os.name != "nt":
        raise DrawingExportError("CADImport bridge requires licensed Windows/.NET runtime")
    # Fail before reading/calculating the large legacy variable set when the
    # required executable is absent. This keeps status and CLI errors specific.
    bridge = Path(bridge).resolve()
    if not bridge.is_file():
        raise DrawingExportError("Compiled licensed CADImportBridge.exe not found")
    report = prepare_variables(resources=Path(resources), bearing_type=bearing_type,
                               parameters=parameters, model=model,
                               accuracy_class=accuracy_class,
                               checked_values=checked_values)
    validated_input_report = report
    if legacy_values is not None and not isinstance(legacy_values, dict):
        raise DrawingExportError("legacy_values must be an explicit mapping")
    # Explicit inputs override source defaults. Keep the source values for the audit.
    overrides = legacy_values or {}
    if bearing_type == "rolling.deep_groove_ball":
        derived, auto_evidence = derive_dgb_drawing_values(
            parameters=parameters, cage=cage, resources=Path(resources),
            chamfer1_mm=chamfer1_mm, radial_clearance_group=radial_clearance_group,
            bearing_model=model)
        report = apply_deep_groove_dimensions(
            report=report, parameters=parameters, legacy_values=derived | overrides)
    elif bearing_type == "rolling.angular_contact_ball":
        race_auto, race_evidence = derive_acb_race_drawing_values(parameters)
        cage_auto, cage_evidence = derive_acb_cage_drawing_values(
            parameters=parameters, cage=cage)
        derived = race_auto | cage_auto
        auto_evidence = {
            "source": "RoBAS ACBGeometry and StraightPocketCage",
            "autofilled_input_keys": sorted(derived),
            "race": race_evidence,
            "cage": cage_evidence,
            "warnings": race_evidence["warnings"] + cage_evidence["warnings"],
        }
        report = apply_angular_contact_dimensions(
            report=report, parameters=parameters, legacy_values=derived | overrides)
    elif bearing_type == "rolling.cylindrical_roller":
        derived, auto_evidence = derive_crb_source_drawing_values(parameters)
        report = apply_cylindrical_roller_dimensions(
            report=report, parameters=parameters, legacy_values=derived | overrides,
            resources=Path(resources))
    else:
        raise DrawingExportError(f"Unsupported drawing family: {bearing_type}")
    report = apply_robas_loads(
        report=report, resources=Path(resources),
        bearing_type=bearing_type, parameters=parameters)
    if chamfer1_mm is not None:
        report = apply_robas_chamfer(
            report=report, resources=Path(resources),
            bearing_type=bearing_type,
            chamfer1_mm=chamfer1_mm, chamfer2_mm=chamfer2_mm)
    if diameter_series is not None:
        if accuracy_class is None:
            raise DrawingExportError("RoBAS technical conditions require accuracy_class")
        lookups = technical_condition_rows(
            resources=Path(resources), bearing_type=bearing_type,
            bore_d_mm=parameters["bore_d_mm"],
            outside_d_mm=parameters["outside_d_mm"],
            accuracy_class=accuracy_class,
            diameter_series=diameter_series)
        report = apply_technical_conditions(report, lookups)
    report = apply_robas_drawing_standards(
        report=report, resources=Path(resources),
        bearing_type=bearing_type, bore_d_mm=parameters["bore_d_mm"],
        accuracy_class=accuracy_class, diameter_series=diameter_series,
        radial_clearance_group=radial_clearance_group)
    template_hashes = [_digest(template) for template in templates]
    crb_layout = uses_crb_layout(bearing_type, configuration)
    if crb_layout:
        profiles = [checked_template(template, digest)
                    for template, digest in zip(templates, template_hashes)]
        report = prepare_crb_layout(report, parameters, len(views))
    # Reapply explicitly checked engineering values, validated on input, only
    # after all automatic source calculations and lookup-table overlays.
    report = restore_checked_values(report, validated_input_report, checked_values)
    # Verify the effective model TEXT after all checked-value overlays.
    # This covers a model supplied through checked_values, not just through
    # the separate model option. Source-catalog conflicts fail before export.
    model_consistency = audit_drawing_design(
        resources=Path(resources), bearing_type=bearing_type,
        parameters=parameters,
        model_label=effective_drawing_model(report),
        configuration=configuration, accuracy_class=accuracy_class,
        diameter_series=diameter_series)
    legacy_override_evidence = explicit_legacy_override_audit(derived, legacy_values)
    # Faithfully reproduce FrmMain.ChangeCADTexts: all DataTable rows participate
    # in the original replacement loop, including blank/DBNull values.
    # The original software does not require the complete database to be filled.
    if not isinstance(request_hash, str) or len(request_hash) != 64 or any(c not in "0123456789abcdef" for c in request_hash):
        raise DrawingExportError("Expected lowercase SHA256 of the confirmed 3D design request")
    target_root = Path(output_root)
    target_root.mkdir(parents=True, exist_ok=True)
    rows = bridge_values(report)
    identity = sha256(json.dumps({
        "request_hash": request_hash, "db_sha256": report["database_sha256"],
        "templates_sha256": template_hashes,
        **({"crb_annotation_layout": LAYOUT_VERSION} if crb_layout else {}),
        "variables": rows, "engine": "robas.dwg.cadimport.v1.svgpreview.v3.variable-diagnostics.v1.standards.v1.design-values.v1",
        "drawing_audit_version": "template-provenance-and-model-consistency.v1",
        "model_consistency": model_consistency,
        "legacy_override_evidence": legacy_override_evidence,
        "radial_clearance_group": radial_clearance_group,
        **_drawing_cache_markers(bearing_type, auto_evidence),
    }, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()
    destination = target_root / identity
    if destination.exists():
        verify_drawing_bundle(destination, identity)
        return destination
    with tempfile.TemporaryDirectory(prefix=".drawing-staging-", dir=target_root) as temp:
        folder = Path(temp)
        mapping = folder / "variables.json"
        mapping.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
        sheets = []
        for page, (name, template, digest) in enumerate(zip(views, templates, template_hashes), 1):
            output = folder / (name + ".dxf")
            try:
                result = subprocess.run(
                    [str(bridge), "batch", str(template.resolve()), str(output), str(mapping)],
                    capture_output=True, text=True, encoding="utf-8", errors="replace",
                    timeout=120, check=True)
            except subprocess.CalledProcessError as error:
                detail = (error.stderr or error.stdout or "").strip()
                if "license is required" in detail.lower() or "license registration failed" in detail.lower():
                    raise DrawingExportError("CADImport license registration is required") from error
                raise DrawingExportError(
                    f"CADImport bridge failed for {name}: {detail or error}"
                ) from error
            try:
                response = json.loads(result.stdout)
            except ValueError as error:
                raise DrawingExportError(f"CADImport response is not JSON for {name}") from error
            if response.get("exact_match_count", 0) < 1 or not output.is_file():
                raise DrawingExportError(f"CADImport did not replace any TEXT in {name}")
            if _digest(template) != digest:
                raise DrawingExportError(f"Template changed during export: {template.name}")
            layout_evidence = {}
            if crb_layout:
                document, evidence = repair_crb_export(
                    output, profiles[page - 1], response.get("texts"), rows, page, len(views))
                layout_evidence["crb_annotation_layout"] = evidence
            else:
                document = ezdxf.readfile(output)
            try:
                variable_diagnostics = sheet_variable_diagnostics(report, response.get("matched_keys"))
            except ValueError as error:
                raise DrawingExportError(f"Invalid CADImport TEXT-key diagnostics in {name}") from error
            # Reuse the final readback. Audit and preview never save changes to disk.
            audit = document.audit()
            if audit.errors:
                raise DrawingExportError(
                    f"DXF fatal audit errors in {name}: {len(audit.errors)}")
            suspected_unmapped = suspected_unmapped_dxf_tokens(
                document, (row["name"] for row in report["variables"]))
            preview = folder / (name + ".svg")
            preview_report = render_document_preview(document, preview)
            sheets.append({
                **layout_evidence,
                "view": name, "file": output.name, "size_bytes": output.stat().st_size,
                "sha256": _digest(output), "template_sha256": digest,
                "template_file": template.name,
                "preview_file": preview.name, "preview_size_bytes": preview.stat().st_size,
                "preview_sha256": _digest(preview),
                "preview_diagnostics": preview_report,
                "variable_diagnostics": variable_diagnostics,
                "suspected_unmapped_text_diagnostics": suspected_unmapped,
                "text_replacements": response["exact_match_count"],
                "dxf_audit_nonfatal_fixes": len(audit.fixes),
                "non_text_entities": response.get("non_text_entity_count"),
            })
        drawing_diagnostics = bundle_variable_diagnostics(report, sheets)
        manifest = {
            "schema_version": "robas.drawing.bundle.v1",
            "status": "ROBAS_TEMPLATE_TEXT_EXPORTED_UNREVIEWED",
            "unfilled_database_variable_names": report["unresolved_names"],
            "unfilled_database_variable_count": report["unresolved_count"],
            **drawing_diagnostics,
            "technical_condition_rows": report.get("technical_rows_applied", 0),
            "legacy_design_evidence": auto_evidence,
            "drawing_model_consistency": model_consistency,
            "legacy_input_override_evidence": legacy_override_evidence,
            "standard_lookup_evidence": report.get("standard_lookup_evidence", []),
            "standard_lookup_warnings": report.get("standard_lookup_warnings", []),
            "radial_clearance_group": radial_clearance_group,
            "diameter_series": diameter_series,
            "chamfer_lookup_warning": report.get("chamfer_lookup_warning"),
            "accuracy_class": accuracy_class,
            "robas_load_evidence": report.get("legacy_load_evidence"),
            "manufacturing_approved": False,
            "bearing_type": bearing_type,
            "configuration": configuration,
            "template_composition_review": (
                "ORIGINAL_FRMMAIN_N_SET" if bearing_type != "rolling.cylindrical_roller"
                or configuration == "N" else "INFERRED_SOURCE_FILES_AUTOCAD_REVIEW_REQUIRED"),
            "request_hash": request_hash,
            "database_sha256": report["database_sha256"],
            "bundle_key": identity,
            "engine": ("CADImport DWG TEXT replacement + verified CRB annotation layers"
                       if crb_layout else "CADImport original DWG template TEXT replacement"),
            "sheets": sheets,
        }
        (folder / "drawing_manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
        mapping.unlink()  # Source variable values remain in the source SQLite DB.
        verify_drawing_bundle(folder, identity)
        try:
            folder.rename(destination)
        except OSError:
            if not destination.exists():
                raise
            verify_drawing_bundle(destination, identity)
    return destination
