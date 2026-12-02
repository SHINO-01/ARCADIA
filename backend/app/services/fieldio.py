"""Field data in and out.

In: a boundary from the files farmers and agronomists already have - GeoJSON, KML/KMZ (Google
Earth, most FMIS exports), or a zipped Shapefile (QGIS, John Deere Operations Center, Climate
FieldView). Out: the farm as GeoJSON (boundary, bed sections with their live state, tracks, yard,
zones) and the as-applied record as CSV (every work pass and harvest with who, where, when).
ISO 11783-10 (ISOXML) and ADAPT are deliberately not generated here: both need a task-controller
vocabulary (devices, products, rates) ARCADIA does not model; the GeoJSON export carries the same
geometry and section identifiers a converter would need.
"""
from __future__ import annotations

import csv
import io
import json
import re
import zipfile
from xml.etree import ElementTree as ET

from shapely.geometry import MultiPolygon, Polygon, mapping, shape
from shapely.ops import unary_union

MAX_UPLOAD = 25 * 1024 * 1024


class ImportError_(ValueError):
    pass


def _ring_from_text(text: str) -> list[list[float]]:
    pts = []
    for tok in text.replace("\n", " ").split():
        parts = tok.split(",")
        if len(parts) >= 2:
            pts.append([float(parts[0]), float(parts[1])])
    return pts


def _polygons_from_kml(data: bytes) -> list[Polygon]:
    root = ET.fromstring(data)
    polys: list[Polygon] = []
    for el in root.iter():
        if el.tag.split("}")[-1] != "Polygon":
            continue
        outer = inner = None
        for sub in el.iter():
            tag = sub.tag.split("}")[-1]
            if tag == "outerBoundaryIs":
                outer = sub
            if tag == "coordinates" and outer is not None and inner is None and sub in list(outer.iter()):
                ring = _ring_from_text(sub.text or "")
                if len(ring) >= 4:
                    polys.append(Polygon(ring))
                outer = None
    return polys


def _polygons_from_shapefile_zip(data: bytes) -> list[Polygon]:
    try:
        import shapefile  # pyshp
    except ImportError as e:  # pragma: no cover
        raise ImportError_("shapefile support needs the pyshp package") from e
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        names = {n.lower().rsplit(".", 1)[-1]: n for n in z.namelist() if "." in n and not n.endswith("/")}
        if "shp" not in names:
            raise ImportError_("the zip holds no .shp file")
        shp = io.BytesIO(z.read(names["shp"]))
        shx = io.BytesIO(z.read(names["shx"])) if "shx" in names else None
        dbf = io.BytesIO(z.read(names["dbf"])) if "dbf" in names else None
        prj = z.read(names["prj"]).decode("latin-1") if "prj" in names else ""
    if prj and not re.search(r"GCS_WGS_1984|WGS 84|WGS84|EPSG[^0-9]*4326", prj, re.I):
        raise ImportError_("the shapefile is not in WGS84 (EPSG:4326); reproject it before importing")
    rd = shapefile.Reader(shp=shp, shx=shx, dbf=dbf)
    polys: list[Polygon] = []
    for sh in rd.shapes():
        geo = shape(sh.__geo_interface__)
        if geo.geom_type == "Polygon":
            polys.append(geo)
        elif geo.geom_type == "MultiPolygon":
            polys.extend(geo.geoms)
    return polys


def _polygons_from_geojson(data: bytes) -> list[Polygon]:
    obj = json.loads(data)
    feats = obj.get("features", [obj]) if obj.get("type") == "FeatureCollection" else [obj]
    polys: list[Polygon] = []
    for f in feats:
        geom = f.get("geometry", f) if f.get("type") == "Feature" else f
        if not geom or "type" not in geom:
            continue
        g = shape(geom)
        if g.geom_type == "Polygon":
            polys.append(g)
        elif g.geom_type == "MultiPolygon":
            polys.extend(g.geoms)
    return polys


def boundary_from_upload(filename: str, data: bytes) -> dict:
    """A GeoJSON Feature (Polygon, WGS84) from an uploaded boundary file. Several polygons are
    merged when they touch; otherwise the largest one is the field."""
    if len(data) > MAX_UPLOAD:
        raise ImportError_("file larger than 25 MB")
    name = (filename or "").lower()
    if name.endswith(".kmz"):
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            kml = next((n for n in z.namelist() if n.lower().endswith(".kml")), None)
            if not kml:
                raise ImportError_("the KMZ holds no .kml")
            polys = _polygons_from_kml(z.read(kml))
    elif name.endswith(".kml") or data.lstrip().startswith(b"<"):
        polys = _polygons_from_kml(data)
    elif name.endswith(".zip") or data[:2] == b"PK":
        polys = _polygons_from_shapefile_zip(data)
    else:
        try:
            polys = _polygons_from_geojson(data)
        except (ValueError, AttributeError) as e:
            raise ImportError_("not GeoJSON, KML, KMZ or a zipped Shapefile") from e
    polys = [p for p in polys if p.is_valid and not p.is_empty] or [p.buffer(0) for p in polys if not p.is_empty]
    if not polys:
        raise ImportError_("no polygon found in the file")
    for p in polys:
        minx, miny, maxx, maxy = p.bounds
        if not (-180 <= minx <= maxx <= 180 and -90 <= miny <= maxy <= 90):
            raise ImportError_("coordinates are not longitude/latitude (WGS84); reproject the file to EPSG:4326")
    merged = unary_union(polys)
    if isinstance(merged, MultiPolygon):
        merged = max(merged.geoms, key=lambda g: g.area)
    poly = Polygon(merged.exterior)   # holes are not fields; obstacles come from the imagery
    coords = [[round(x, 7), round(y, 7)] for x, y in poly.exterior.coords]
    return {"type": "Feature", "properties": {"source": filename, "polygons_in_file": len(polys)},
            "geometry": {"type": "Polygon", "coordinates": [coords]}}


def farm_geojson(farm: dict, layout: dict, zones: list[dict]) -> dict:
    """One FeatureCollection: boundary, every layout feature (sections with live state, tracks,
    pads, hazards) and the zones, with the farm's metadata on the collection."""
    feats = [{"type": "Feature", "geometry": mapping(shape(farm["boundary"]["geometry"] if "geometry" in farm["boundary"] else farm["boundary"])),
              "properties": {"layer": "boundary", "name": farm["name"], "area_m2": farm["area_m2"]}}]
    feats += layout.get("features", [])
    for z in zones:
        feats.append({"type": "Feature", "geometry": {"type": "Polygon", "coordinates": [z["polygon"]]},
                      "properties": {"layer": "zone", "kind": z["kind"], "name": z["name"], "speed_mps": z.get("speed_mps")}})
    return {"type": "FeatureCollection", "name": farm["name"], "crs": {"type": "name", "properties": {"name": "urn:ogc:def:crs:OGC:1.3:CRS84"}},
            "properties": {"farm_id": farm["id"], "status": farm.get("status"), "crop": farm.get("crop"), "exported_at": farm.get("exported_at")},
            "features": feats}


def records_csv(rows: list[dict]) -> str:
    """As-applied records: one line per completed work pass or harvest."""
    out = io.StringIO()
    w = csv.DictWriter(out, fieldnames=["time", "kind", "section", "crop", "robot", "operator", "status", "kg", "mission_id", "note"], extrasaction="ignore")
    w.writeheader()
    for r in rows:
        w.writerow(r)
    return out.getvalue()
