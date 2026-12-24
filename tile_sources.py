import math
from urllib.parse import urlencode

MERC = 20037508.342789244

def tile_bbox(z, x, y):
    span = 2 * MERC / (2 ** z)
    left = -MERC + x * span
    top = MERC - y * span
    return left, top - span, left + span, top

def eox_chain(z, y, x):
    return [
        # Esri World Imagery (sub-metre) first: EOX Sentinel-2 is 10 m and stays blurry when zoomed in.
        ('arcgis-world-imagery', 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/%d/%d/%d' % (z, y, x)),
        ('eox-s2cloudless', 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/%d/%d/%d.jpg' % (z, y, x)),
        ('gibs-blue-marble', 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8/%d/%d/%d.jpg' % (min(z, 8), y >> max(0, z - 8), x >> max(0, z - 8))),
    ]

def lights_chain(z, y, x):
    return [
        ('gibs-black-marble', 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/%d/%d/%d.png' % (z, y, x)),
        ('gibs-black-marble-2012', 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2012-01-01/GoogleMapsCompatible_Level8/%d/%d/%d.png' % (z, y, x)),
    ]

def rain_chain(z, x, y, path):
    left, bottom, right, top = tile_bbox(z, x, y)
    wms = 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows?' + urlencode({
        'service': 'WMS', 'version': '1.1.1', 'request': 'GetMap', 'layers': 'conus_bref_qcd',
        'srs': 'EPSG:3857', 'bbox': '%.3f,%.3f,%.3f,%.3f' % (left, bottom, right, top),
        'width': 256, 'height': 256, 'format': 'image/png', 'transparent': 'true'})
    return [
        ('rainviewer', 'https://tilecache.rainviewer.com' + path[len('/tiles/rain'):]),
        ('iem-nexrad-n0q', 'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/%d/%d/%d.png' % (z, x, y)),
        ('noaa-mrms-bref', wms),
    ]

def cascade(chain, fetch_one):
    """Try each free source in order; return (result, tier_name, tier_index)."""
    last = None
    for index, (name, url) in enumerate(chain):
        try:
            result = fetch_one(url)
        except Exception as exc:  # Bad or network failure: try the next tier
            last = exc
            continue
        if result and result[0] == 200:
            return result, name, index + 1
        if result and result[0] == 204:
            return result, name, index + 1  # an explicit empty tile is an answer, not a failure
        last = result
    if isinstance(last, Exception):
        raise last
    raise RuntimeError('all tile sources unavailable')
