#!/usr/bin/env python3
"""Create a demo farm end to end through the API (stdlib only):
boundary -> site analysis -> adaptive layout -> recommended crop -> activation."""
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

ENV = Path(__file__).resolve().parent.parent / ".env"
LOCAL = dict(line.split("=", 1) for line in (ENV.read_text().splitlines() if ENV.exists() else []) if "=" in line and not line.startswith("#"))
BASE = os.environ.get("ARCADIA_API") or f"http://localhost:{LOCAL.get('HTTP_PORT') or 8080}/api"
# North Field: an irrigated row-crop field west of Madera, California (San Joaquin Valley), chosen because it
# is real farmland on flat ground (slope < 0.5 %, no buildings inside). The site analysis confirms both.
DEMO = {
    "name": "North Field",
    "seed": 42,
    "boundary": {"type": "Feature", "properties": {}, "geometry": {"type": "Polygon", "coordinates": [[
        [-120.2553, 36.9245], [-120.2514, 36.9245], [-120.2514, 36.9287], [-120.2553, 36.9287], [-120.2553, 36.9245]]]}},
}
COOKIE = ""


def call(method, path, body=None, timeout=300):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"}
    if COOKIE:
        headers["Cookie"] = COOKIE
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"null")


def login() -> None:
    """When the deployment requires a login (ARCADIA_AUTH_REQUIRED=true), sign in with ARCADIA_USER / ARCADIA_PASSWORD,
    or on this machine with the first admin account from .env."""
    global COOKIE
    user, pw = os.environ.get("ARCADIA_USER"), os.environ.get("ARCADIA_PASSWORD")
    if not (user and pw) and BASE.startswith("http://localhost:"):
        user, pw = LOCAL.get("ARCADIA_ADMIN_USER"), LOCAL.get("ARCADIA_ADMIN_PASSWORD")
    if not (user and pw):
        return
    req = urllib.request.Request(BASE + "/auth/login", data=json.dumps({"username": user, "password": pw}).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            COOKIE = r.headers.get("Set-Cookie", "").split(";")[0]
    except urllib.error.HTTPError as e:
        if e.code != 401:
            raise
        if not call("GET", "/auth/session").get("auth_required", True):
            return      # an open dashboard: no sign-in needed
        sys.exit(f"The sign-in as {user} was refused (its password has probably been changed). "
                 "Run it again with ARCADIA_USER and ARCADIA_PASSWORD set to an admin account.")


def say(msg):
    print(f"    {msg}", flush=True)


login()
farm = call("POST", "/farms", DEMO)
fid = farm["id"]
say(f"farm {farm['name']}: {farm['area_m2'] / 10000:.1f} ha")
call("POST", f"/farms/{fid}/analyze")
for _ in range(200):
    st = (call("GET", f"/farms/{fid}/analysis").get("status") or {})
    if st.get("done"):
        break
    time.sleep(3)
a = call("GET", f"/farms/{fid}/analysis")
say(f"site: {len((a.get('imagery') or {}).get('roads', []))} roads detected, {(a.get('soil') or {}).get('texture')} soil, "
    f"{(a.get('climate') or {}).get('annual_rain_mm')} mm/yr ({(a.get('climate') or {}).get('source')})")
site = a.get("site") or {}
say(f"suitability: {site.get('summary', 'not assessed')}")
if site and not site.get("ok"):
    for w in site.get("warnings", []):
        say(f"  ! {w}")
farm = call("POST", f"/farms/{fid}/plan", {})
L = farm["plan"]["layout"]
say(f"layout: {L['sections']} sections in {len(L.get('zones', []))} zone(s), {L['cropped_pct']}% cropped")
crops = call("GET", f"/farms/{fid}/crops")
best = next((c for c in crops if c["recommended"]), crops[0])
say(f"crop: {best['name']} (median {best['yield_t_ha']['p50']} t/ha, margin ${best['margin_usd_ha']['p50']:.0f}/ha)")
call("POST", f"/farms/{fid}/crop", {"crop": best["crop"]})
farm = call("POST", f"/farms/{fid}/activate")
say(f"activated: {farm['status']}")
sys.exit(0)
