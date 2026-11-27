
from flask import Flask, jsonify, Response, request
from flask_cors import CORS
from requests.exceptions import RequestException
from math import radians, sin, cos, sqrt, atan2

from backend.services.traffic_service import (
    get_bengaluru_incidents,
    get_traffic_flow_tile,
    get_live_route,
    search_bengaluru_places
)


# ==========================================
# 1. FLASK CONFIGURATION
# ==========================================

app = Flask(__name__)
CORS(app)


# ==========================================
# 2. DISTANCE CALCULATION
# ==========================================

def calculate_distance_km(lat1, lon1, lat2, lon2):

    earth_radius = 6371

    dlat = radians(lat2 - lat1)
    dlon = radians(lon2 - lon1)

    a = (
        sin(dlat / 2) ** 2
        + cos(radians(lat1))
        * cos(radians(lat2))
        * sin(dlon / 2) ** 2
    )

    c = 2 * atan2(sqrt(a), sqrt(1 - a))

    return earth_radius * c


# ==========================================
# 3. EXTRACT INCIDENT COORDINATES
# ==========================================

def get_incident_coordinates(feature):

    geometry = feature.get("geometry") or {}

    geometry_type = geometry.get("type")

    coordinates = geometry.get("coordinates", [])

    points = []

    def collect_points(value):

        if (
            isinstance(value, (list, tuple))
            and len(value) >= 2
            and isinstance(value[0], (int, float))
            and isinstance(value[1], (int, float))
        ):

            # GeoJSON uses [longitude, latitude].
            points.append((value[1], value[0]))

        elif isinstance(value, (list, tuple)):

            for item in value:
                collect_points(item)

    if geometry_type == "GeometryCollection":

        for item in geometry.get("geometries", []):

            points.extend(
                get_incident_coordinates({
                    "geometry": item
                })
            )

    else:

        collect_points(coordinates)

    return points


# ==========================================
# 4. INCIDENT DISTANCE
# ==========================================

def get_incident_distance(feature, latitude, longitude):

    points = get_incident_coordinates(feature)

    if not points:
        return None

    distances = []

    for point_lat, point_lon in points:

        distance = calculate_distance_km(
            latitude,
            longitude,
            point_lat,
            point_lon
        )

        distances.append(distance)

    return min(distances) if distances else None


# ==========================================
# 5. NORMALIZE TOMTOM INCIDENTS
# ==========================================

def convert_incidents_to_geojson(incidents):

    features = []

    for incident in incidents:

        if not isinstance(incident, dict):
            continue

        geometry = incident.get("geometry")

        if not isinstance(geometry, dict):
            continue

        properties = incident.get("properties") or {}

        features.append({
            "type": "Feature",
            "geometry": geometry,
            "properties": properties
        })

    return features


# ==========================================
# 6. HOME / HEALTH CHECK
# ==========================================

@app.route("/")
def home():

    return jsonify({
        "project": "Smart City Intelligence",
        "status": "Backend running",
        "location": "Bengaluru"
    })


# ==========================================
# 7. TOMTOM TRAFFIC INCIDENTS
# ==========================================

@app.route("/api/traffic/incidents")
def traffic_incidents():

    try:

        data = get_bengaluru_incidents()

        incidents = data.get("incidents", [])

        return jsonify({
            "status": "success",
            "source": "TomTom Traffic API",
            "location": "Bengaluru",
            "total": len(incidents),
            "data": data
        })

    except ValueError as error:

        app.logger.error(
            "Traffic configuration error: %s",
            str(error)
        )

        return jsonify({
            "status": "error",
            "message": str(error)
        }), 400

    except RequestException:

        app.logger.exception(
            "TomTom incident request failed"
        )

        return jsonify({
            "status": "error",
            "message": "TomTom traffic incident request failed."
        }), 502

    except Exception:

        app.logger.exception(
            "Unexpected traffic incident error"
        )

        return jsonify({
            "status": "error",
            "message": "Unable to process traffic incidents."
        }), 500


# ==========================================
# 8. TRAFFIC INCIDENTS - GEOJSON
# ==========================================

@app.route("/api/traffic/map-incidents")
def map_incidents():

    try:

        data = get_bengaluru_incidents()

        incidents = data.get("incidents", [])

        features = convert_incidents_to_geojson(
            incidents
        )

        return jsonify({
            "type": "FeatureCollection",
            "features": features,
            "total": len(features),
            "source": "TomTom Traffic API",
            "location": "Bengaluru"
        })

    except ValueError as error:

        app.logger.error(
            "Traffic configuration error: %s",
            str(error)
        )

        return jsonify({
            "status": "error",
            "message": str(error)
        }), 400

    except RequestException:

        app.logger.exception(
            "TomTom map incident request failed"
        )

        return jsonify({
            "status": "error",
            "message": "Unable to retrieve live traffic incidents."
        }), 502

    except Exception:

        app.logger.exception(
            "Unexpected map incident error"
        )

        return jsonify({
            "status": "error",
            "message": "Unable to process map traffic incidents."
        }), 500


# ==========================================
# 9. NEARBY INCIDENTS
# ==========================================

@app.route("/api/traffic/nearby")
def nearby_incidents():

    try:

        latitude = float(
            request.args.get("latitude")
        )

        longitude = float(
            request.args.get("longitude")
        )

        radius = float(
            request.args.get("radius", 5)
        )

        if not -90 <= latitude <= 90:

            return jsonify({
                "status": "error",
                "message": "Invalid latitude."
            }), 400

        if not -180 <= longitude <= 180:

            return jsonify({
                "status": "error",
                "message": "Invalid longitude."
            }), 400

        if not 0 < radius <= 10:

            return jsonify({
                "status": "error",
                "message": "Radius must be greater than 0 and at most 10 km."
            }), 400

        data = get_bengaluru_incidents()

        incidents = convert_incidents_to_geojson(
            data.get("incidents", [])
        )

        nearby = []

        for feature in incidents:

            distance = get_incident_distance(
                feature,
                latitude,
                longitude
            )

            if distance is None:
                continue

            if distance > radius:
                continue

            item = dict(feature)

            item["distanceFromSelectedLocationKm"] = round(
                distance,
                2
            )

            nearby.append(item)

        nearby.sort(
            key=lambda item: item[
                "distanceFromSelectedLocationKm"
            ]
        )

        return jsonify({
            "status": "success",
            "source": "TomTom Traffic API",
            "radiusKm": radius,
            "total": len(nearby),
            "features": nearby
        })

    except (TypeError, ValueError):

        return jsonify({
            "status": "error",
            "message": "Provide valid latitude, longitude and radius."
        }), 400

    except RequestException:

        app.logger.exception(
            "Nearby incident request failed"
        )

        return jsonify({
            "status": "error",
            "message": "Unable to retrieve nearby traffic incidents."
        }), 502

    except Exception:

        app.logger.exception(
            "Unexpected nearby incident error"
        )

        return jsonify({
            "status": "error",
            "message": "Unable to process nearby traffic incidents."
        }), 500


# ==========================================
# 10. TOMTOM TRAFFIC FLOW TILES
# ==========================================

@app.route("/api/traffic/flow/<int:z>/<int:x>/<int:y>")
def traffic_flow_tile(z, x, y):

    try:

        tile = get_traffic_flow_tile(z, x, y)

        return Response(
            tile,
            mimetype="image/png"
        )

    except ValueError as error:

        app.logger.error(
            "Traffic flow configuration error: %s",
            str(error)
        )

        return jsonify({
            "status": "error",
            "message": str(error)
        }), 400

    except RequestException:

        app.logger.exception(
            "TomTom traffic flow tile request failed"
        )

        return jsonify({
            "status": "error",
            "message": "TomTom traffic flow request failed."
        }), 502

    except Exception:

        app.logger.exception(
            "Unexpected traffic flow error"
        )

        return jsonify({
            "status": "error",
            "message": "Unable to process traffic flow tile."
        }), 500


# ==========================================
# 11. BENGALURU LOCATION SEARCH
# ==========================================

@app.route("/api/location/search")
def search_location():

    query = request.args.get(
        "query",
        ""
    ).strip()

    if not query:

        return jsonify({
            "status": "error",
            "message": "Please enter a location."
        }), 400

    if len(query) > 150:

        return jsonify({
            "status": "error",
            "message": "Search query is too long."
        }), 400

    try:

        locations = search_bengaluru_places(query)

        return jsonify({
            "status": "success",
            "count": len(locations),
            "results": locations,
            "source": "TomTom Places Search"
        })

    except ValueError as error:

        app.logger.error(
            "Location search configuration error: %s",
            str(error)
        )

        return jsonify({
            "status": "error",
            "message": str(error)
        }), 400

    except RequestException:

        app.logger.exception(
            "TomTom place search failed"
        )

        return jsonify({
            "status": "error",
            "message": "TomTom place search failed."
        }), 502

    except Exception:

        app.logger.exception(
            "Unexpected location search error"
        )

        return jsonify({
            "status": "error",
            "message": "Unable to process location search."
        }), 500


# ==========================================
# 12. LIVE TRAFFIC-AWARE ROUTE CALCULATION
# ==========================================

@app.route("/api/route")
def calculate_route():

    try:

        origin_lat = float(
            request.args.get("origin_lat")
        )

        origin_lon = float(
            request.args.get("origin_lon")
        )

        destination_lat = float(
            request.args.get("destination_lat")
        )

        destination_lon = float(
            request.args.get("destination_lon")
        )

        # Validate coordinates.

        if not all(
            -90 <= latitude <= 90
            for latitude in [
                origin_lat,
                destination_lat
            ]
        ):

            return jsonify({
                "status": "error",
                "message": "Invalid latitude."
            }), 400

        if not all(
            -180 <= longitude <= 180
            for longitude in [
                origin_lon,
                destination_lon
            ]
        ):

            return jsonify({
                "status": "error",
                "message": "Invalid longitude."
            }), 400

        # Request routes from TomTom.
        # Live traffic configuration is handled by
        # get_live_route() in traffic_service.py.

        data = get_live_route(
            origin_lat,
            origin_lon,
            destination_lat,
            destination_lon
        )

        routes = data.get("routes", [])

        if not routes:

            return jsonify({
                "status": "error",
                "message": "TomTom did not return any routes.",
                "source": "TomTom Routing API"
            }), 404

        return jsonify({
            "status": "success",
            "source": "TomTom Routing API",
            "routeCount": len(routes),
            "data": data
        })

    except (TypeError, ValueError):

        return jsonify({
            "status": "error",
            "message": (
                "Please provide valid origin and destination coordinates."
            )
        }), 400

    except RequestException:

        app.logger.exception(
            "TomTom route calculation failed"
        )

        return jsonify({
            "status": "error",
            "message": "TomTom route calculation failed."
        }), 502

    except Exception:

        app.logger.exception(
            "Unexpected route calculation error"
        )

        return jsonify({
            "status": "error",
            "message": "Unable to process route calculation."
        }), 500


# ==========================================
# 13. RUN APPLICATION
# ==========================================

if __name__ == "__main__":
    import os

    app.run(
        host="0.0.0.0",
        port=int(os.environ.get("PORT", 5003)),
        debug=False
    )