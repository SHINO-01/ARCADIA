import io
import json
import zipfile

import pytest

from app.services import fieldio

RING = [[-120.2553, 36.9245], [-120.2514, 36.9245], [-120.2514, 36.9287], [-120.2553, 36.9287], [-120.2553, 36.9245]]


def test_geojson_feature_collection_merges_touching_polygons():
    a = {"type": "Polygon", "coordinates": [RING]}
    b = {"type": "Polygon", "coordinates": [[[-120.2514, 36.9245], [-120.2490, 36.9245], [-120.2490, 36.9287], [-120.2514, 36.9287], [-120.2514, 36.9245]]]}
    fc = {"type": "FeatureCollection", "features": [{"type": "Feature", "geometry": a, "properties": {}}, {"type": "Feature", "geometry": b, "properties": {}}]}
    f = fieldio.boundary_from_upload("fields.geojson", json.dumps(fc).encode())
    xs = [x for x, _ in f["geometry"]["coordinates"][0]]
    assert min(xs) == pytest.approx(-120.2553) and max(xs) == pytest.approx(-120.2490)
    assert f["properties"]["polygons_in_file"] == 2


def test_kml():
    coords = " ".join(f"{x},{y},0" for x, y in RING)
    kml = f'<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>North</name><Polygon><outerBoundaryIs><LinearRing><coordinates>{coords}</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></Document></kml>'
    f = fieldio.boundary_from_upload("north.kml", kml.encode())
    assert len(f["geometry"]["coordinates"][0]) == 5
    assert f["geometry"]["coordinates"][0][0] == pytest.approx(RING[0])


def test_shapefile_zip():
    shapefile = pytest.importorskip("shapefile")
    shp, shx, dbf = io.BytesIO(), io.BytesIO(), io.BytesIO()
    w = shapefile.Writer(shp=shp, shx=shx, dbf=dbf)
    w.field("name", "C")
    w.poly([RING])
    w.record("north")
    w.close()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("north.shp", shp.getvalue()); z.writestr("north.shx", shx.getvalue()); z.writestr("north.dbf", dbf.getvalue())
        z.writestr("north.prj", 'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["Degree",0.0174532925199433]]')
    f = fieldio.boundary_from_upload("north.zip", buf.getvalue())
    assert f["geometry"]["type"] == "Polygon" and len(f["geometry"]["coordinates"][0]) >= 5


def test_rejects_projected_coordinates_and_junk():
    projected = {"type": "Polygon", "coordinates": [[[567000, 4087000], [568000, 4087000], [568000, 4088000], [567000, 4087000]]]}
    with pytest.raises(fieldio.ImportError_):
        fieldio.boundary_from_upload("utm.geojson", json.dumps(projected).encode())
    with pytest.raises(fieldio.ImportError_):
        fieldio.boundary_from_upload("notes.txt", b"hello")


def test_records_csv():
    csv = fieldio.records_csv([{"time": "2026-12-02T10:00:00+00:00", "kind": "seed", "section": "S1", "crop": "maize", "robot": "ugv-1", "operator": "auto", "status": "completed", "kg": "", "mission_id": "m1", "note": ""}])
    assert csv.splitlines()[0].startswith("time,kind,section,crop,robot") and "ugv-1" in csv
