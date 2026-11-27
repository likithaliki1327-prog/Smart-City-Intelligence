"use strict";

// ==========================================
// 1. CONFIGURATION
// ==========================================

// Local development uses Flask port 5003.
// For production, set window.SMART_CITY_API before this script loads,
// or change this URL to your deployed backend URL.
const API_BASE = (
    window.SMART_CITY_API || "http://127.0.0.1:5003"
).replace(/\/$/, "");

const BENGALURU_CENTER = [12.9716, 77.5946];
const REFRESH_INTERVAL = 60000;

let allIncidents = [];
let selectedOrigin = null;
let selectedDestination = null;
let routeLine = null;
let originMarker = null;
let destinationMarker = null;
let incidentLayer = null;
let currentRoute = null;
let trafficFlowLayer = null;
let incidentChart = null;
let lastUpdated = null;

const $ = (id) => document.getElementById(id);


// ==========================================
// 2. SHARED HELPERS
// ==========================================

function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
    })[char]);
}

function showToast(message) {
    const toast = $("toast");
    if (!toast) return;

    toast.textContent = message;
    toast.classList.add("show");

    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => {
        toast.classList.remove("show");
    }, 3000);
}

function setText(id, value) {
    const element = $(id);
    if (element) element.textContent = value;
}

function setHTML(id, value) {
    const element = $(id);
    if (element) element.innerHTML = value;
}

async function apiFetch(path, options = {}) {
    const response = await fetch(`${API_BASE}${path}`, {
        ...options,
        headers: {
            ...(options.headers || {})
        }
    });

    const contentType = response.headers.get("content-type") || "";

    if (!response.ok) {
        let message = `Server error (${response.status})`;

        if (contentType.includes("application/json")) {
            const errorData = await response.json().catch(() => ({}));
            message = errorData.message || message;
        }

        throw new Error(message);
    }

    if (contentType.includes("application/json")) {
        return response.json();
    }

    return response;
}

function formatTime(date = new Date()) {
    return date.toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
    });
}

function getIncidentType(feature) {
    const properties = feature?.properties || {};
    const raw = String(
        properties.iconCategory ||
        properties.category ||
        properties.type ||
        feature?.type ||
        ""
    ).toLowerCase();

    if (raw.includes("jam") || raw.includes("congestion") || raw === "1") {
        return "jam";
    }

    if (raw.includes("clos") || raw.includes("block") || raw === "6") {
        return "roadClosed";
    }

    if (raw.includes("work") || raw.includes("construction") || raw === "7") {
        return "roadWorks";
    }

    return "other";
}

function getIncidentTitle(feature) {
    const properties = feature?.properties || {};
    const events = properties.events;

    let description = "";

    if (Array.isArray(events) && events.length) {
        description = events[0]?.description || "";
    } else if (events && typeof events === "object") {
        description = events.description || "";
    }

    return (
        description ||
        properties.description ||
        properties.from ||
        properties.to ||
        "Traffic incident"
    );
}

function getIncidentLocation(feature) {
    const properties = feature?.properties || {};

    return [
        properties.from,
        properties.to
    ].filter(Boolean).join(" → ") ||
    properties.roadName ||
    properties.roadNumbers?.join(", ") ||
    "Bengaluru";
}

function getIncidentColor(type) {
    if (type === "jam") return "#ffad55";
    if (type === "roadClosed") return "#ff6577";
    if (type === "roadWorks") return "#42a5ff";
    return "#9aa9bd";
}

function countIncidents(features) {
    const counts = {
        all: features.length,
        jam: 0,
        roadClosed: 0,
        roadWorks: 0
    };

    features.forEach(feature => {
        const type = getIncidentType(feature);
        if (Object.prototype.hasOwnProperty.call(counts, type)) {
            counts[type]++;
        }
    });

    return counts;
}

function validCoordinate(latitude, longitude) {
    return Number.isFinite(Number(latitude)) &&
        Number.isFinite(Number(longitude)) &&
        Number(latitude) >= -90 &&
        Number(latitude) <= 90 &&
        Number(longitude) >= -180 &&
        Number(longitude) <= 180;
}


// ==========================================
// 3. MAP INITIALIZATION
// ==========================================

let map = null;
let overviewMap = null;
let routeMap = null;

function createBaseMap(elementId, zoom = 11) {
    const element = $(elementId);
    if (!element || !window.L) return null;

    const instance = L.map(elementId, {
        zoomControl: false
    }).setView(BENGALURU_CENTER, zoom);

    L.control.zoom({
        position: "bottomright"
    }).addTo(instance);

    L.tileLayer(
        "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
        {
            maxZoom: 19,
            attribution: "&copy; OpenStreetMap contributors"
        }
    ).addTo(instance);

    return instance;
}

function initializeMaps() {
    map = createBaseMap("map", 11);
    overviewMap = createBaseMap("overviewMap", 11);
    routeMap = createBaseMap("routeMap", 12);

    if (map) {
        incidentLayer = L.layerGroup().addTo(map);

        trafficFlowLayer = L.tileLayer(
            `${API_BASE}/api/traffic/flow/{z}/{x}/{y}`,
            {
                tileSize: 256,
                opacity: 0.7,
                maxZoom: 18,
                attribution: "Traffic data: TomTom"
            }
        );

        trafficFlowLayer.addTo(map);
    }
}

function invalidateMapSizes() {
    setTimeout(() => {
        [map, overviewMap, routeMap].forEach(instance => {
            if (instance) instance.invalidateSize();
        });
    }, 150);
}


// ==========================================
// 4. INCIDENT GEOMETRY
// ==========================================

function collectGeometryCoordinates(geometry) {
    if (!geometry) return [];

    const points = [];

    function walk(value) {
        if (
            Array.isArray(value) &&
            value.length >= 2 &&
            typeof value[0] === "number" &&
            typeof value[1] === "number"
        ) {
            points.push([value[1], value[0]]);
            return;
        }

        if (Array.isArray(value)) {
            value.forEach(walk);
        }
    }

    if (geometry.type === "GeometryCollection") {
        (geometry.geometries || []).forEach(item => {
            points.push(...collectGeometryCoordinates(item));
        });
    } else {
        walk(geometry.coordinates);
    }

    return points.filter(point =>
        validCoordinate(point[0], point[1])
    );
}

function getFeatureCenter(feature) {
    const points = collectGeometryCoordinates(feature.geometry);
    if (!points.length) return null;

    const latitude = points.reduce((sum, p) => sum + p[0], 0) / points.length;
    const longitude = points.reduce((sum, p) => sum + p[1], 0) / points.length;

    return [latitude, longitude];
}

function distanceKm(a, b) {
    const earthRadius = 6371;
    const toRadians = value => value * Math.PI / 180;

    const lat1 = toRadians(a[0]);
    const lat2 = toRadians(b[0]);
    const dLat = toRadians(b[0] - a[0]);
    const dLon = toRadians(b[1] - a[1]);

    const h =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1) * Math.cos(lat2) *
        Math.sin(dLon / 2) ** 2;

    return 2 * earthRadius * Math.asin(Math.sqrt(h));
}

function getNearbyIncidents(center, radius = 10) {
    if (!center) return allIncidents;

    return allIncidents
        .map(feature => {
            const featureCenter = getFeatureCenter(feature);

            return {
                feature,
                distance: featureCenter
                    ? distanceKm(center, featureCenter)
                    : Infinity
            };
        })
        .filter(item => item.distance <= radius)
        .sort((a, b) => a.distance - b.distance);
}


// ==========================================
// 5. INCIDENT MAP MARKERS
// ==========================================

function getEnabledIncidentTypes() {
    return Array.from(
        document.querySelectorAll(".incident-filter:checked")
    ).map(input => input.value);
}

function addIncidentToMap(targetMap, feature, layerGroup) {
    if (!targetMap || !feature?.geometry) return;

    const type = getIncidentType(feature);
    const color = getIncidentColor(type);
    const title = getIncidentTitle(feature);
    const location = getIncidentLocation(feature);

    const geoLayer = L.geoJSON(feature, {
        pointToLayer: (geoFeature, latlng) => {
            return L.circleMarker(latlng, {
                radius: 7,
                color,
                weight: 2,
                fillColor: color,
                fillOpacity: 0.85
            });
        },
        style: {
            color,
            weight: 5,
            opacity: 0.85
        }
    });

    geoLayer.bindPopup(`
        <strong>${escapeHTML(title)}</strong>
        <br>${escapeHTML(location)}
        <br><small>${escapeHTML(type)}</small>
    `);

    geoLayer.addTo(layerGroup);
}

function renderIncidentMap() {
    if (!map || !incidentLayer) return;

    incidentLayer.clearLayers();

    const enabledTypes = getEnabledIncidentTypes();

    allIncidents.forEach(feature => {
        const type = getIncidentType(feature);

        if (enabledTypes.includes(type)) {
            addIncidentToMap(map, feature, incidentLayer);
        }
    });

    updateIncidentStatistics();
    renderIncidentList();
    renderOverviewMap();
    renderRecentIncidents();
    renderAnalytics();
    renderAlerts();
}

function renderOverviewMap() {
    if (!overviewMap) return;

    if (!overviewMap._incidentLayer) {
        overviewMap._incidentLayer = L.layerGroup().addTo(overviewMap);
    }

    overviewMap._incidentLayer.clearLayers();

    allIncidents.slice(0, 150).forEach(feature => {
        addIncidentToMap(
            overviewMap,
            feature,
            overviewMap._incidentLayer
        );
    });
}


// ==========================================
// 6. LOAD LIVE INCIDENT DATA
// ==========================================

async function loadTrafficData(showMessage = false) {
    setText("mapStatus", "Loading live traffic incidents...");

    try {
        const data = await apiFetch("/api/traffic/map-incidents");

        if (data.type !== "FeatureCollection" ||
            !Array.isArray(data.features)) {
            throw new Error(
                data.message || "Invalid GeoJSON response from backend."
            );
        }

        allIncidents = data.features.filter(feature =>
            feature &&
            feature.type === "Feature" &&
            feature.geometry
        );

        lastUpdated = new Date();

        setText(
            "mapStatus",
            `Live data · ${allIncidents.length} incidents · Updated ${formatTime(lastUpdated)}`
        );

        setText("connectionStatus", "Live connection");
        setText("trafficServiceStatus", "Connected");

        const status = $("connectionStatus");
        if (status) status.style.color = "#37d69a";

        renderIncidentMap();

        if (showMessage) showToast("Traffic data refreshed.");

        return true;

    } catch (error) {
        console.error("Traffic loading error:", error);

        setText("mapStatus", `Traffic unavailable: ${error.message}`);
        setText("connectionStatus", "Connection error");
        setText("trafficServiceStatus", "Unavailable");

        if (!allIncidents.length) {
            setHTML("incidentList",
                `<div class="empty-state">${escapeHTML(error.message)}</div>`
            );
        }

        if (showMessage) showToast(error.message);

        return false;
    }
}


// ==========================================
// 7. INCIDENT STATISTICS
// ==========================================

function updateIncidentStatistics() {
    const counts = countIncidents(allIncidents);

    setText("totalIncidents", counts.all);
    setText("jamCount", counts.jam);
    setText("closureCount", counts.roadClosed);
    setText("roadWorksCount", counts.roadWorks);

    setText("mapTotal", counts.all);
    setText("mapJams", counts.jam);
    setText("mapClosures", counts.roadClosed);
    setText("mapWorks", counts.roadWorks);

    setText("analyticsTotal", counts.all);
    setText("analyticsJams", counts.jam);
    setText("analyticsClosures", counts.roadClosed);
    setText("analyticsWorks", counts.roadWorks);
}

function renderIncidentList() {
    const container = $("incidentList");
    if (!container) return;

    const center = selectedOrigin
        ? [selectedOrigin.latitude, selectedOrigin.longitude]
        : BENGALURU_CENTER;

    const nearby = getNearbyIncidents(center, 10).slice(0, 15);

    if (!nearby.length) {
        container.innerHTML = `<div class="empty-state">No incidents found in this area.</div>`;
        return;
    }

    container.innerHTML = nearby.map(item => {
        const feature = item.feature;
        const type = getIncidentType(feature);

        return `
            <div class="incident-item">
                <span class="item-dot" style="background:${getIncidentColor(type)}"></span>
                <div class="item-content">
                    <strong>${escapeHTML(getIncidentTitle(feature))}</strong>
                    <small>${escapeHTML(getIncidentLocation(feature))}</small>
                    <small>${Number.isFinite(item.distance) ? item.distance.toFixed(1) + " km from map centre" : "Distance unavailable"}</small>
                </div>
            </div>
        `;
    }).join("");
}

function renderRecentIncidents() {
    const container = $("recentIncidents");
    if (!container) return;

    const latest = allIncidents.slice(0, 5);

    if (!latest.length) {
        container.innerHTML = `<div class="empty-state">No recent incidents available.</div>`;
        return;
    }

    container.innerHTML = latest.map(feature => {
        const type = getIncidentType(feature);

        return `
            <div class="recent-item">
                <span class="item-dot" style="background:${getIncidentColor(type)}"></span>
                <div class="item-content">
                    <strong>${escapeHTML(getIncidentTitle(feature))}</strong>
                    <small>${escapeHTML(getIncidentLocation(feature))}</small>
                </div>
            </div>
        `;
    }).join("");
}


// ==========================================
// 8. ANALYTICS
// ==========================================

function renderAnalytics() {
    const counts = countIncidents(allIncidents);

    const rows = [
        { label: "Traffic jams", value: counts.jam, color: "#ffad55" },
        { label: "Road closures", value: counts.roadClosed, color: "#ff6577" },
        { label: "Road works", value: counts.roadWorks, color: "#42a5ff" }
    ];

    const max = Math.max(1, ...rows.map(row => row.value));

    setHTML("analyticsBreakdown", rows.map(row => `
        <div class="breakdown-row">
            <span>${row.label}</span>
            <div class="breakdown-track">
                <div class="breakdown-fill"
                     style="width:${row.value / max * 100}%;background:${row.color}"></div>
            </div>
            <strong>${row.value}</strong>
        </div>
    `).join(""));

    const canvas = $("incidentChart");
    if (!canvas || !window.Chart) return;

    if (incidentChart) incidentChart.destroy();

    incidentChart = new Chart(canvas, {
        type: "doughnut",
        data: {
            labels: ["Traffic jams", "Road closures", "Road works"],
            datasets: [{
                data: [counts.jam, counts.roadClosed, counts.roadWorks],
                backgroundColor: ["#ffad55", "#ff6577", "#42a5ff"],
                borderColor: "#101c2e",
                borderWidth: 4
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    position: "bottom",
                    labels: {
                        color: "#aab8ca",
                        padding: 18,
                        usePointStyle: true,
                        font: { size: 10 }
                    }
                }
            }
        }
    });
}


// ==========================================
// 9. CITY ALERTS
// ==========================================

function renderAlerts() {
    const container = $("alertsList");
    if (!container) return;

    if (!allIncidents.length) {
        container.innerHTML = `<div class="empty-state">No alerts available.</div>`;
        return;
    }

    container.innerHTML = allIncidents.slice(0, 30).map(feature => {
        const type = getIncidentType(feature);
        const tagClass = type === "roadClosed"
            ? "closure"
            : type === "roadWorks"
                ? "works"
                : "";

        const label = type === "roadClosed"
            ? "ROAD CLOSURE"
            : type === "roadWorks"
                ? "ROAD WORKS"
                : "TRAFFIC JAM";

        return `
            <div class="alert-item">
                <span class="item-dot" style="background:${getIncidentColor(type)}"></span>
                <div class="item-content">
                    <strong>${escapeHTML(getIncidentTitle(feature))}</strong>
                    <small>${escapeHTML(getIncidentLocation(feature))}</small>
                    <span class="alert-tag ${tagClass}">${label}</span>
                </div>
            </div>
        `;
    }).join("");
}


// ==========================================
// 10. LOCATION SEARCH
// ==========================================

async function searchLocations(query) {
    const data = await apiFetch(
        `/api/location/search?query=${encodeURIComponent(query)}`
    );

    if (!Array.isArray(data.results)) {
        throw new Error(data.message || "Location search returned no results.");
    }

    return data.results;
}

function renderSuggestions(container, locations, onSelect) {
    if (!container) return;

    if (!locations.length) {
        container.innerHTML = `<div class="suggestion-item">No matching locations found</div>`;
        container.classList.add("show");
        return;
    }

    container.innerHTML = locations.map((location, index) => `
        <div class="suggestion-item" data-index="${index}">
            <strong>${escapeHTML(location.name)}</strong>
            <small>${escapeHTML(location.address || location.type || "")}</small>
        </div>
    `).join("");

    container.classList.add("show");

    container.querySelectorAll(".suggestion-item[data-index]").forEach(item => {
        item.addEventListener("click", () => {
            const location = locations[Number(item.dataset.index)];
            onSelect(location);
            container.classList.remove("show");
            container.innerHTML = "";
        });
    });
}

function setupLocationAutocomplete(inputId, resultsId, kind) {
    const input = $(inputId);
    const results = $(resultsId);

    if (!input || !results) return;

    let debounceTimer = null;
    let searchToken = 0;

    input.addEventListener("input", () => {
        clearTimeout(debounceTimer);

        const query = input.value.trim();

        if (query.length < 3) {
            results.classList.remove("show");
            results.innerHTML = "";
            return;
        }

        debounceTimer = setTimeout(async () => {
            const token = ++searchToken;

            try {
                const locations = await searchLocations(query);
                if (token !== searchToken) return;

                renderSuggestions(results, locations, location => {
                    input.value = location.name;

                    if (kind === "origin") {
                        setOrigin(location);
                    } else {
                        setDestination(location);
                    }
                });

            } catch (error) {
                console.error("Location search error:", error);
                results.innerHTML = `<div class="suggestion-item">${escapeHTML(error.message)}</div>`;
                results.classList.add("show");
            }
        }, 350);
    });

    document.addEventListener("click", event => {
        if (!input.contains(event.target) && !results.contains(event.target)) {
            results.classList.remove("show");
        }
    });
}

function setOrigin(location) {
    if (!validCoordinate(location.latitude, location.longitude)) {
        showToast("Invalid origin coordinates.");
        return;
    }

    selectedOrigin = location;

    if (map) {
        if (originMarker) map.removeLayer(originMarker);

        originMarker = L.marker([
            location.latitude,
            location.longitude
        ]).addTo(map).bindPopup(
            `<strong>Origin</strong><br>${escapeHTML(location.name)}`
        );

        map.setView([location.latitude, location.longitude], 14);
    }

    if (routeMap) {
        if (routeOriginMarker) routeMap.removeLayer(routeOriginMarker);

        routeOriginMarker = L.marker([
            location.latitude,
            location.longitude
        ]).addTo(routeMap).bindPopup("Starting point");
    }

    setText("routeStatus", `Starting point selected: ${location.name}`);
    renderIncidentList();
}

let routeOriginMarker = null;
let routeDestinationMarker = null;

function setDestination(location) {
    if (!validCoordinate(location.latitude, location.longitude)) {
        showToast("Invalid destination coordinates.");
        return;
    }

    selectedDestination = location;

    if (map) {
        if (destinationMarker) map.removeLayer(destinationMarker);

        destinationMarker = L.marker([
            location.latitude,
            location.longitude
        ]).addTo(map).bindPopup(
            `<strong>Destination</strong><br>${escapeHTML(location.name)}`
        );
    }

    if (routeMap) {
        if (routeDestinationMarker) routeMap.removeLayer(routeDestinationMarker);

        routeDestinationMarker = L.marker([
            location.latitude,
            location.longitude
        ]).addTo(routeMap).bindPopup("Destination");
    }

    setText("routeStatus", `Destination selected: ${location.name}`);
}


// ==========================================
// 11. CURRENT LOCATION
// ==========================================

function useCurrentLocation() {
    if (!navigator.geolocation) {
        showToast("Geolocation is not supported by this browser.");
        return;
    }

    setText("routeStatus", "Getting your current location...");

    navigator.geolocation.getCurrentPosition(
        position => {
            const location = {
                name: "My Current Location",
                address: "Current device location",
                latitude: position.coords.latitude,
                longitude: position.coords.longitude,
                type: "Current location"
            };

            selectedOrigin = location;

            if ($("originInput")) {
                $("originInput").value = location.name;
            }

            setOrigin(location);
            showToast("Current location selected.");
        },
        error => {
            let message = "Unable to get your location.";

            if (error.code === error.PERMISSION_DENIED) {
                message = "Location permission was denied.";
            } else if (error.code === error.POSITION_UNAVAILABLE) {
                message = "Your location is unavailable.";
            } else if (error.code === error.TIMEOUT) {
                message = "Location request timed out.";
            }

            setText("routeStatus", message);
            showToast(message);
        },
        {
            enableHighAccuracy: true,
            timeout: 15000,
            maximumAge: 30000
        }
    );
}


// ==========================================
// 12. ROUTE RESPONSE HANDLING
// ==========================================

function getRoutesFromResponse(response) {
    if (Array.isArray(response?.data?.routes)) {
        return response.data.routes;
    }

    if (Array.isArray(response?.routes)) {
        return response.routes;
    }

    if (Array.isArray(response?.data?.data?.routes)) {
        return response.data.data.routes;
    }

    return [];
}

function extractRouteCoordinates(route) {
    const coordinates = [];

    const legs = route?.legs || [];

    legs.forEach(leg => {
        const points = leg?.points || [];

        points.forEach(point => {
            const latitude = Number(point.latitude);
            const longitude = Number(point.longitude);

            if (validCoordinate(latitude, longitude)) {
                coordinates.push([latitude, longitude]);
            }
        });
    });

    if (!coordinates.length && route?.geometry?.coordinates) {
        const geometry = route.geometry;

        if (geometry.type === "LineString") {
            geometry.coordinates.forEach(point => {
                coordinates.push([point[1], point[0]]);
            });
        } else if (geometry.type === "MultiLineString") {
            geometry.coordinates.flat().forEach(point => {
                coordinates.push([point[1], point[0]]);
            });
        }
    }

    return coordinates.filter(point =>
        validCoordinate(point[0], point[1])
    );
}

function getRouteSummary(route) {
    const summary = route?.summary || {};

    const lengthMeters = Number(summary.lengthInMeters || 0);
    const travelSeconds = Number(summary.travelTimeInSeconds || 0);
    const delaySeconds = Number(summary.trafficDelayInSeconds || 0);

    return {
        distance: lengthMeters
            ? (lengthMeters / 1000).toFixed(1) + " km"
            : "Not available",
        duration: travelSeconds
            ? Math.round(travelSeconds / 60) + " min"
            : "Not available",
        delay: delaySeconds
            ? Math.round(delaySeconds / 60) + " min"
            : "0 min"
    };
}

async function findRoute() {
    if (!selectedOrigin || !selectedDestination) {
        setText("routeStatus", "Please select both origin and destination.");
        showToast("Choose an origin and destination first.");
        return;
    }

    const origin = selectedOrigin;
    const destination = selectedDestination;

    if (!validCoordinate(origin.latitude, origin.longitude) ||
        !validCoordinate(destination.latitude, destination.longitude)) {
        setText("routeStatus", "Invalid route coordinates.");
        return;
    }

    setText("routeStatus", "Calculating route using live traffic...");
    setHTML("routeDetails", "");

    const params = new URLSearchParams({
        origin_lat: origin.latitude,
        origin_lon: origin.longitude,
        destination_lat: destination.latitude,
        destination_lon: destination.longitude
    });

    try {
        const response = await apiFetch(`/api/route?${params.toString()}`);
        const routes = getRoutesFromResponse(response);

        if (!routes.length) {
            throw new Error(response.message || "No route was returned.");
        }

        currentRoute = routes[0];

        drawRoutes(routes);

        const summary = getRouteSummary(routes[0]);

        setHTML("routeDetails", `
            <div class="route-result">
                <strong>Recommended route</strong>
                <span>Distance: ${escapeHTML(summary.distance)}</span><br>
                <span>Estimated travel time: ${escapeHTML(summary.duration)}</span><br>
                <span>Traffic delay: ${escapeHTML(summary.delay)}</span>
            </div>
        `);

        setText("routeStatus", "Route calculated successfully.");
        showToast("Route calculated.");

    } catch (error) {
        console.error("Route calculation error:", error);
        setText("routeStatus", `Route calculation failed: ${error.message}`);
        showToast(error.message);
    }
}

function drawRoutes(routes) {
    if (!routeMap) return;

    if (routeLine) {
        routeMap.removeLayer(routeLine);
        routeLine = null;
    }

    const route = routes[0];
    const coordinates = extractRouteCoordinates(route);

    if (!coordinates.length) {
        throw new Error(
            "The route response did not contain drawable route coordinates."
        );
    }

    routeLine = L.polyline(coordinates, {
        color: "#36d6d0",
        weight: 6,
        opacity: 0.9
    }).addTo(routeMap);

    const bounds = routeLine.getBounds();

    if (bounds.isValid()) {
        routeMap.fitBounds(bounds, { padding: [35, 35] });
    }

    if (selectedOrigin) {
        if (routeOriginMarker) routeMap.removeLayer(routeOriginMarker);

        routeOriginMarker = L.marker([
            selectedOrigin.latitude,
            selectedOrigin.longitude
        ]).addTo(routeMap).bindPopup("Origin");
    }

    if (selectedDestination) {
        if (routeDestinationMarker) routeMap.removeLayer(routeDestinationMarker);

        routeDestinationMarker = L.marker([
            selectedDestination.latitude,
            selectedDestination.longitude
        ]).addTo(routeMap).bindPopup("Destination");
    }
}


// ==========================================
// 13. CITIZEN REPORTS
// ==========================================

const REPORT_STORAGE_KEY = "smartCityCitizenReports";

function getSavedReports() {
    try {
        const reports = JSON.parse(
            localStorage.getItem(REPORT_STORAGE_KEY) || "[]"
        );

        return Array.isArray(reports) ? reports : [];
    } catch {
        return [];
    }
}

function saveReports(reports) {
    localStorage.setItem(
        REPORT_STORAGE_KEY,
        JSON.stringify(reports)
    );
}

function renderReports() {
    const reports = getSavedReports();

    setText("reportCount", reports.length);

    const container = $("reportsList");
    if (!container) return;

    if (!reports.length) {
        container.innerHTML = `<div class="empty-state">No reports submitted yet.</div>`;
        return;
    }

    container.innerHTML = reports.map(report => `
        <article class="report-card">
            <strong>${escapeHTML(report.type)}</strong>
            <p>${escapeHTML(report.description)}</p>
            <small>⌖ ${escapeHTML(report.location)}</small><br>
            <small>${escapeHTML(report.priority)} priority · ${escapeHTML(report.date)}</small>
        </article>
    `).join("");
}

function submitCitizenReport(event) {
    event.preventDefault();

    const type = $("reportType").value;
    const location = $("reportLocation").value.trim();
    const description = $("reportDescription").value.trim();
    const priority = $("reportPriority").value;

    if (!type || !location || !description) {
        setText("reportMessage", "Please complete all required fields.");
        return;
    }

    const reports = getSavedReports();

    reports.unshift({
        id: Date.now(),
        type,
        location,
        description,
        priority,
        date: new Date().toLocaleString("en-IN")
    });

    saveReports(reports);

    $("reportForm").reset();
    setText("reportMessage", "Report saved in this browser.");
    renderReports();
    showToast("Citizen report saved.");
}


// ==========================================
// 14. NEARBY SERVICES
// ==========================================

async function searchNearbyServices(event) {
    event.preventDefault();

    const query = $("nearbyQuery").value.trim();

    if (query.length < 2) {
        setText("nearbyStatus", "Enter at least two characters.");
        return;
    }

    setText("nearbyStatus", "Searching Bengaluru locations...");
    setHTML("nearbyResults", "");

    try {
        const results = await searchLocations(query);

        if (!results.length) {
            setText("nearbyStatus", "No matching places were found.");
            return;
        }

        setText("nearbyStatus", `${results.length} places found.`);

        setHTML("nearbyResults", results.map(place => {
            const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
                `${place.latitude},${place.longitude}`
            )}`;

            return `
                <article class="nearby-card">
                    <div class="place-icon">⌖</div>
                    <h3>${escapeHTML(place.name)}</h3>
                    <p>${escapeHTML(place.address || "Bengaluru")}</p>
                    <p>${escapeHTML(place.type || "Place")}</p>
                    <a href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Open in Maps →</a>
                </article>
            `;
        }).join(""));

    } catch (error) {
        console.error("Nearby search error:", error);
        setText("nearbyStatus", error.message);
    }
}


// ==========================================
// 15. NAVIGATION
// ==========================================

const PAGE_TITLES = {
    overview: "City Overview",
    traffic: "Traffic Intelligence",
    route: "Route Planner",
    reports: "Citizen Reports",
    nearby: "Nearby Services",
    analytics: "City Analytics",
    alerts: "City Alerts"
};

function showPage(pageId) {
    if (!PAGE_TITLES[pageId]) return;

    document.querySelectorAll(".page-section").forEach(section => {
        section.classList.toggle("active", section.id === pageId);
    });

    document.querySelectorAll(".nav-link").forEach(link => {
        link.classList.toggle(
            "active",
            link.dataset.section === pageId
        );
    });

    setText("pageTitle", PAGE_TITLES[pageId]);
    setText("breadcrumbCurrent", pageId.toUpperCase());

    history.replaceState(null, "", `#${pageId}`);

    $("sidebar")?.classList.remove("open");

    invalidateMapSizes();

    if (pageId === "traffic") renderIncidentMap();
    if (pageId === "analytics") renderAnalytics();
    if (pageId === "alerts") renderAlerts();
    if (pageId === "reports") renderReports();
}

function initializeNavigation() {
    document.querySelectorAll(".nav-link").forEach(link => {
        link.addEventListener("click", event => {
            event.preventDefault();
            showPage(link.dataset.section);
        });
    });

    document.querySelectorAll("[data-go]").forEach(button => {
        button.addEventListener("click", () => {
            showPage(button.dataset.go);
        });
    });

    $("menuButton")?.addEventListener("click", () => {
        $("sidebar")?.classList.add("open");
    });

    $("closeSidebar")?.addEventListener("click", () => {
        $("sidebar")?.classList.remove("open");
    });

    const initialPage = location.hash.replace("#", "");

    showPage(PAGE_TITLES[initialPage] ? initialPage : "overview");
}


// ==========================================
// 16. EVENT LISTENERS
// ==========================================

function initializeEventListeners() {
    $("refreshBtn")?.addEventListener("click", () => {
        loadTrafficData(true);
    });

    $("alertsRefreshBtn")?.addEventListener("click", () => {
        loadTrafficData(true);
    });

    $("resetMapBtn")?.addEventListener("click", () => {
        if (map) map.setView(BENGALURU_CENTER, 11);
        if (overviewMap) overviewMap.setView(BENGALURU_CENTER, 11);
        showToast("Map reset to Bengaluru.");
    });

    $("currentLocationBtn")?.addEventListener("click", useCurrentLocation);
    $("findRouteBtn")?.addEventListener("click", findRoute);

    $("reportForm")?.addEventListener("submit", submitCitizenReport);
    $("nearbySearchForm")?.addEventListener("submit", searchNearbyServices);

    document.querySelectorAll(".incident-filter").forEach(input => {
        input.addEventListener("change", renderIncidentMap);
    });

    setupLocationAutocomplete(
        "originInput",
        "originResults",
        "origin"
    );

    setupLocationAutocomplete(
        "destinationInput",
        "destinationResults",
        "destination"
    );
}


// ==========================================
// 17. DATE AND REFRESH
// ==========================================

function updateDate() {
    const element = $("currentDate");

    if (element) {
        element.textContent = new Date().toLocaleDateString(
            "en-IN",
            {
                weekday: "short",
                day: "2-digit",
                month: "short",
                year: "numeric"
            }
        ).toUpperCase();
    }
}


// ==========================================
// 18. APPLICATION STARTUP
// ==========================================

async function initializeApplication() {
    updateDate();

    if (!window.L) {
        setText("connectionStatus", "Map library unavailable");
        setText("mapStatus", "Leaflet could not be loaded.");
        return;
    }

    initializeMaps();
    initializeNavigation();
    initializeEventListeners();
    renderReports();

    await loadTrafficData();

    setInterval(() => {
        loadTrafficData(false);
    }, REFRESH_INTERVAL);
}

document.addEventListener(
    "DOMContentLoaded",
    initializeApplication
);