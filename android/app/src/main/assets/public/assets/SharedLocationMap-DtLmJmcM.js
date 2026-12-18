import { A as Route, C as MESSAGE_MAX_LENGTH, E as WifiOff, F as MessageCircle, H as __toESM, I as MapPin, L as LoaderCircle, N as Play, P as Pause, R as Crosshair, S as deriveSharedLocationOverlayNotice, T as X, V as require_react, _ as formatExactTimestamp, a as resolveSharedParticipantAccuracyCircles, c as PR, i as reconcileAccuracyCircleSource, j as RefreshCw, k as Send, l as ZR, n as ACCURACY_STROKE_PAINT, o as SharedMarkerMotionCoordinator, r as DEFAULT_ACCURACY_STALE_AGE_MS, s as maplibre_gl_worker_default, t as ACCURACY_FILL_PAINT, u as kz, v as formatRelativeAgeLabel, w as require_jsx_runtime, x as INITIAL_SHARED_LOCATION_DIAGNOSTICS, y as ConfirmDialog, z as ArrowLeft } from "./index-Kn_fPvM-.js";
// src/features/chat/sharedLocationFreshness.ts
var import_react = /* @__PURE__ */ __toESM(require_react(), 1);
function formatLocationFreshnessLabel(timestamp, nowMs = Date.now(), options = {}) {
	const time = Date.parse(timestamp);
	if (!Number.isFinite(time)) return "Time unavailable";
	const seconds = Math.max(0, Math.floor((nowMs - time) / 1e3));
	if (seconds >= 20) {
		let elapsed;
		if (seconds < 60) elapsed = `${seconds}s`;
		else if (seconds < 3600) elapsed = `${Math.floor(seconds / 60)}m`;
		else elapsed = `${Math.floor(seconds / 3600)}h`;
		if (options.isOffline) return `Offline · last seen ${elapsed} ago`;
		if (options.hasUploadError) return `Upload failed · last seen ${elapsed} ago`;
		if (options.hasFetchError) return `Connection issue · last seen ${elapsed} ago`;
		return `GPS signal lost · last seen ${elapsed} ago`;
	}
	if (seconds < 10) return "Updated just now";
	return `Updated ${seconds}s ago`;
}
/**
* Computes milliseconds until the freshness label next needs a refresh, or null
* if the timestamp cannot be parsed. Updates every second under 60s, then slows
* to boundary/15s checks once elapsed >= 60s.
*/
function getLocationFreshnessRefreshDelayMs(timestamp, nowMs = Date.now()) {
	const time = Date.parse(timestamp);
	if (!Number.isFinite(time)) return null;
	const elapsedMs = Math.max(0, nowMs - time);
	if (elapsedMs < 6e4) {
		const remainder = elapsedMs % 1e3;
		return Math.max(250, 1e3 - remainder);
	}
	const nextMinuteRemainder = 6e4 - elapsedMs % 6e4;
	return Math.min(15e3, Math.max(1e3, nextMinuteRemainder));
}
// src/features/chat/sharedLocationMapHelpers.ts
function distanceBetweenCoordsMeters(aLat, aLng, bLat, bLng) {
	const radians = (value) => value * Math.PI / 180;
	const dLat = radians(bLat - aLat);
	const dLng = radians(bLng - aLng);
	const value = Math.sin(dLat / 2) ** 2 + Math.cos(radians(aLat)) * Math.cos(radians(bLat)) * Math.sin(dLng / 2) ** 2;
	return 12742e3 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}
function isValidCoordinatePair(latitude, longitude) {
	return Number.isFinite(latitude) && Number.isFinite(longitude) && latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180;
}
/**
* Computes a safe camera target for 1 or more valid shared locations, collapsing
* degenerate near-identical bounds onto a centered zoom instead of a zero-area box.
*/
function computeSharedMapBounds(locations) {
	const valid = locations.filter((item) => isValidCoordinatePair(item.latitude, item.longitude));
	if (valid.length === 0) return { kind: "none" };
	if (valid.length === 1) return {
		kind: "single",
		center: [valid[0].longitude, valid[0].latitude],
		zoom: 15
	};
	let minLng = Number.POSITIVE_INFINITY;
	let maxLng = Number.NEGATIVE_INFINITY;
	let minLat = Number.POSITIVE_INFINITY;
	let maxLat = Number.NEGATIVE_INFINITY;
	for (const item of valid) {
		if (item.longitude < minLng) minLng = item.longitude;
		if (item.longitude > maxLng) maxLng = item.longitude;
		if (item.latitude < minLat) minLat = item.latitude;
		if (item.latitude > maxLat) maxLat = item.latitude;
	}
	if (Math.abs(maxLng - minLng) < 1e-5 && Math.abs(maxLat - minLat) < 1e-5) return {
		kind: "single",
		center: [(minLng + maxLng) / 2, (minLat + maxLat) / 2],
		zoom: 15
	};
	return {
		kind: "bounds",
		bounds: [[minLng, minLat], [maxLng, maxLat]]
	};
}
/**
* Fits the map automatically when the first participant appears AND re-fits once
* when the second participant joins, unless the user has manually panned/zoomed.
*/
function decideSharedMapAutoFit(params) {
	const validCount = params.locations.filter((item) => isValidCoordinatePair(item.latitude, item.longitude)).length;
	if (validCount === 0 || params.userInteracted || validCount <= params.previousFittedCount) return {
		decision: { kind: "none" },
		nextFittedCount: params.previousFittedCount
	};
	return {
		decision: computeSharedMapBounds(params.locations),
		nextFittedCount: validCount
	};
}
/**
* Applies slight horizontal screen-space separation when both participants are
* practically co-located (<15m) so neither pin/label obscures the other.
*/
function computeOverlappingMarkerOffsets(ownLocation, peerLocation) {
	if (!ownLocation || !peerLocation || !isValidCoordinatePair(ownLocation.latitude, ownLocation.longitude) || !isValidCoordinatePair(peerLocation.latitude, peerLocation.longitude)) return {
		own: [0, 0],
		peer: [0, 0]
	};
	if (distanceBetweenCoordsMeters(ownLocation.latitude, ownLocation.longitude, peerLocation.latitude, peerLocation.longitude) < 15) return {
		own: [-22, 0],
		peer: [22, 0]
	};
	return {
		own: [0, 0],
		peer: [0, 0]
	};
}
/** Compares a MapLibre marker's current pixel offset with the next offset. */
function hasSharedMarkerOffsetChanged(previous, next) {
	return previous.x !== next[0] || previous.y !== next[1];
}
// src/features/chat/familyMapMarkers.ts
var FAMILY_MARKERS_SOURCE_ID = "family-location-points";
var FAMILY_MARKER_HALO_LAYER_ID = "family-location-halo";
var FAMILY_MARKER_HEADING_LAYER_ID = "family-location-heading";
var FAMILY_MARKER_CIRCLE_LAYER_ID = "family-location-circle";
var FAMILY_MARKER_LABEL_LAYER_ID = "family-location-labels";
var FAMILY_MARKER_OWN_COLOR = "#2563EB";
var FAMILY_MARKER_PEER_COLOR = "#10B981";
var FAMILY_HEADING_IMAGE_OWN = "family-heading-own";
var FAMILY_HEADING_IMAGE_PEER = "family-heading-peer";
function buildFamilyLabelImageId(role, label) {
	if (role === "own") return "family-label-own";
	let hash = 2166136261;
	for (let i = 0; i < label.length; i += 1) {
		hash ^= label.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return `family-label-peer-${(hash >>> 0).toString(36)}`;
}
function resolveFamilyMarkerDescriptors(params) {
	const { locations, frames, currentUserId, peerUserId, peerLabel, isPeerPaused = false } = params;
	const byUserId = /* @__PURE__ */ new Map();
	for (const location of locations) {
		if (!location || !location.userId) continue;
		if (!isValidCoordinatePair(location.latitude, location.longitude)) continue;
		const isOwn = Boolean(currentUserId && location.userId === currentUserId);
		const isCurrentPeer = Boolean(peerUserId && location.userId === peerUserId);
		if (!isOwn && !isCurrentPeer) continue;
		if (!isOwn && isPeerPaused) continue;
		byUserId.set(location.userId, location);
	}
	const rawResolved = [];
	for (const location of byUserId.values()) {
		const isOwn = Boolean(currentUserId && location.userId === currentUserId);
		const frame = frames?.get(location.userId);
		const useFrameCoords = frame && isValidCoordinatePair(frame.latitude, frame.longitude);
		const latitude = useFrameCoords ? frame.latitude : location.latitude;
		const longitude = useFrameCoords ? frame.longitude : location.longitude;
		let hasHeading = false;
		let headingDegrees = 0;
		if (frame) {
			if (frame.hasHeading && frame.headingDegrees !== null && Number.isFinite(frame.headingDegrees)) {
				hasHeading = true;
				headingDegrees = frame.headingDegrees;
			}
		} else if (typeof location.heading === "number" && Number.isFinite(location.heading) && location.heading >= 0 && location.heading <= 360) {
			hasHeading = true;
			headingDegrees = location.heading;
		}
		rawResolved.push({
			userId: location.userId,
			isOwn,
			latitude,
			longitude,
			headingDegrees,
			hasHeading
		});
	}
	const ownItem = rawResolved.find((item) => item.isOwn);
	const peerItem = rawResolved.find((item) => !item.isOwn);
	const isCoLocated = Boolean(ownItem && peerItem) && distanceBetweenCoordsMeters(ownItem.latitude, ownItem.longitude, peerItem.latitude, peerItem.longitude) < 15;
	const descriptors = rawResolved.map((item) => {
		const role = item.isOwn ? "own" : "peer";
		const label = item.isOwn ? "You" : peerLabel || "Member";
		const labelOffset = isCoLocated ? item.isOwn ? [0, 25] : [0, -25] : [0, 24];
		const circleRadius = isCoLocated ? item.isOwn ? 7.5 : 11 : 8.5;
		const haloRadius = isCoLocated ? item.isOwn ? 13 : 16.5 : item.isOwn ? 15 : 14;
		return {
			userId: item.userId,
			isOwn: item.isOwn,
			role,
			label,
			labelImageId: buildFamilyLabelImageId(role, label),
			labelOffset,
			isCoLocated,
			latitude: item.latitude,
			longitude: item.longitude,
			circleRadius,
			haloRadius,
			headingDegrees: item.headingDegrees,
			hasHeading: item.hasHeading,
			headingImageId: item.isOwn ? FAMILY_HEADING_IMAGE_OWN : FAMILY_HEADING_IMAGE_PEER,
			sortKey: item.isOwn ? 2 : 1
		};
	});
	descriptors.sort((a, b) => a.sortKey - b.sortKey);
	return descriptors;
}
function buildFamilyMarkersGeoJson(descriptors) {
	return {
		type: "FeatureCollection",
		features: descriptors.map((descriptor) => ({
			type: "Feature",
			properties: {
				userId: descriptor.userId,
				isOwn: descriptor.isOwn,
				role: descriptor.role,
				label: descriptor.label,
				labelImageId: descriptor.labelImageId,
				isCoLocated: descriptor.isCoLocated,
				circleRadius: descriptor.circleRadius,
				haloRadius: descriptor.haloRadius,
				headingDegrees: descriptor.headingDegrees,
				hasHeading: descriptor.hasHeading,
				headingImageId: descriptor.headingImageId,
				sortKey: descriptor.sortKey
			},
			geometry: {
				type: "Point",
				coordinates: [descriptor.longitude, descriptor.latitude]
			}
		}))
	};
}
function computeFamilyMarkersRenderKey(descriptors) {
	if (descriptors.length === 0) return "empty";
	return descriptors.map((d) => `${d.role}:${d.userId}:${d.latitude.toFixed(7)},${d.longitude.toFixed(7)}:${d.circleRadius}:${d.haloRadius}:${d.labelOffset[0]},${d.labelOffset[1]}:${d.hasHeading ? d.headingDegrees.toFixed(1) : "nh"}:${d.labelImageId}:${d.label}`).join("|");
}
function reconcileFamilyMarkerSource(params) {
	if (!params.source) return {
		nextRenderKey: params.previousRenderKey,
		updated: false
	};
	const nextRenderKey = computeFamilyMarkersRenderKey(params.descriptors);
	if (nextRenderKey === params.previousRenderKey) return {
		nextRenderKey,
		updated: false
	};
	params.source.setData(buildFamilyMarkersGeoJson(params.descriptors));
	return {
		nextRenderKey,
		updated: true
	};
}
function registerHeadingChevron(map, imageId, fillRgb, fillHex) {
	if (typeof document === "undefined" || map.hasImage(imageId)) return;
	const size = 64;
	const canvas = document.createElement("canvas");
	canvas.width = size;
	canvas.height = size;
	const ctx = canvas.getContext("2d");
	if (!ctx) return;
	const cx = size / 2;
	const cy = size / 2;
	const grad = ctx.createRadialGradient(cx, cy, 8, cx, cy, 29);
	grad.addColorStop(0, `rgba(${fillRgb}, 0.36)`);
	grad.addColorStop(1, `rgba(${fillRgb}, 0.0)`);
	ctx.fillStyle = grad;
	ctx.beginPath();
	ctx.moveTo(cx, cy);
	ctx.arc(cx, cy, 29, -Math.PI * .72, -Math.PI * .28);
	ctx.closePath();
	ctx.fill();
	ctx.fillStyle = fillHex;
	ctx.strokeStyle = "#FFFFFF";
	ctx.lineWidth = 2;
	ctx.lineJoin = "round";
	ctx.beginPath();
	ctx.moveTo(cx, 5);
	ctx.lineTo(40, 17);
	ctx.lineTo(cx, 13.5);
	ctx.lineTo(24, 17);
	ctx.closePath();
	ctx.fill();
	ctx.stroke();
	const imageData = ctx.getImageData(0, 0, size, size);
	map.addImage(imageId, {
		width: size,
		height: size,
		data: imageData.data
	});
}
function registerFamilyHeadingChevronImages(map) {
	registerHeadingChevron(map, FAMILY_HEADING_IMAGE_OWN, "37, 99, 235", FAMILY_MARKER_OWN_COLOR);
	registerHeadingChevron(map, FAMILY_HEADING_IMAGE_PEER, "16, 185, 129", FAMILY_MARKER_PEER_COLOR);
}
function createLabelBadgeImage(label, isOwn) {
	if (typeof document === "undefined") return null;
	const scale = 2;
	const displayText = label.length > 22 ? `${label.slice(0, 21)}…` : label;
	const canvas = document.createElement("canvas");
	const ctx = canvas.getContext("2d");
	if (!ctx) return null;
	const font = "600 11px system-ui, -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif";
	ctx.font = font;
	const textWidth = Math.ceil(ctx.measureText(displayText).width);
	const dotRadius = 3;
	const logicalWidth = Math.max(38, textWidth + 16 + 6 + 5);
	const logicalHeight = 22;
	canvas.width = logicalWidth * scale;
	canvas.height = 44;
	ctx.scale(scale, scale);
	const r = 8;
	const w = logicalWidth - 2;
	const x = 1;
	const y = 1;
	ctx.beginPath();
	ctx.moveTo(9, y);
	ctx.lineTo(x + w - r, y);
	ctx.quadraticCurveTo(x + w, y, x + w, 9);
	ctx.lineTo(x + w, 13);
	ctx.quadraticCurveTo(x + w, 21, x + w - r, 21);
	ctx.lineTo(9, 21);
	ctx.quadraticCurveTo(x, 21, x, 13);
	ctx.lineTo(x, 9);
	ctx.quadraticCurveTo(x, y, 9, y);
	ctx.closePath();
	ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
	ctx.fill();
	ctx.lineWidth = 1;
	ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
	ctx.stroke();
	ctx.beginPath();
	ctx.arc(12, logicalHeight / 2, dotRadius, 0, Math.PI * 2);
	ctx.fillStyle = isOwn ? FAMILY_MARKER_OWN_COLOR : FAMILY_MARKER_PEER_COLOR;
	ctx.fill();
	ctx.font = font;
	ctx.fillStyle = "#FFFFFF";
	ctx.textBaseline = "middle";
	ctx.fillText(displayText, 20, 11.5);
	const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
	return {
		width: canvas.width,
		height: canvas.height,
		data: imgData.data
	};
}
function ensureFamilyLabelBadgeImages(map, descriptors) {
	if (typeof document === "undefined") return;
	for (const descriptor of descriptors) {
		if (map.hasImage(descriptor.labelImageId)) continue;
		const badge = createLabelBadgeImage(descriptor.label, descriptor.isOwn);
		if (!badge) continue;
		map.addImage(descriptor.labelImageId, badge, { pixelRatio: 2 });
	}
}
function installFamilyMarkerLayers(map) {
	registerFamilyHeadingChevronImages(map);
	if (!map.getSource("family-location-points")) map.addSource(FAMILY_MARKERS_SOURCE_ID, {
		type: "geojson",
		data: {
			type: "FeatureCollection",
			features: []
		}
	});
	if (!map.getLayer("family-location-halo")) map.addLayer({
		id: FAMILY_MARKER_HALO_LAYER_ID,
		type: "circle",
		source: FAMILY_MARKERS_SOURCE_ID,
		layout: { "circle-sort-key": [
			"coalesce",
			["get", "sortKey"],
			1
		] },
		paint: {
			"circle-radius": [
				"coalesce",
				["get", "haloRadius"],
				14
			],
			"circle-color": [
				"case",
				[
					"boolean",
					["get", "isOwn"],
					false
				],
				FAMILY_MARKER_OWN_COLOR,
				FAMILY_MARKER_PEER_COLOR
			],
			"circle-opacity": .22
		}
	});
	if (!map.getLayer("family-location-heading")) map.addLayer({
		id: FAMILY_MARKER_HEADING_LAYER_ID,
		type: "symbol",
		source: FAMILY_MARKERS_SOURCE_ID,
		layout: {
			"icon-image": [
				"coalesce",
				["get", "headingImageId"],
				FAMILY_HEADING_IMAGE_OWN
			],
			"icon-size": .9,
			"icon-rotate": [
				"coalesce",
				["get", "headingDegrees"],
				0
			],
			"icon-rotation-alignment": "map",
			"icon-pitch-alignment": "map",
			"icon-allow-overlap": true,
			"icon-ignore-placement": true,
			"symbol-sort-key": [
				"coalesce",
				["get", "sortKey"],
				1
			]
		},
		paint: { "icon-opacity": [
			"case",
			[
				"boolean",
				["get", "hasHeading"],
				false
			],
			.95,
			0
		] }
	});
	if (!map.getLayer("family-location-circle")) map.addLayer({
		id: FAMILY_MARKER_CIRCLE_LAYER_ID,
		type: "circle",
		source: FAMILY_MARKERS_SOURCE_ID,
		layout: { "circle-sort-key": [
			"coalesce",
			["get", "sortKey"],
			1
		] },
		paint: {
			"circle-radius": [
				"coalesce",
				["get", "circleRadius"],
				8.5
			],
			"circle-color": [
				"case",
				[
					"boolean",
					["get", "isOwn"],
					false
				],
				FAMILY_MARKER_OWN_COLOR,
				FAMILY_MARKER_PEER_COLOR
			],
			"circle-stroke-width": 3,
			"circle-stroke-color": "#FFFFFF"
		}
	});
	if (!map.getLayer("family-location-labels")) map.addLayer({
		id: FAMILY_MARKER_LABEL_LAYER_ID,
		type: "symbol",
		source: FAMILY_MARKERS_SOURCE_ID,
		layout: {
			"icon-image": ["get", "labelImageId"],
			"icon-anchor": "center",
			"icon-offset": [
				"case",
				[
					"boolean",
					["get", "isCoLocated"],
					false
				],
				[
					"case",
					[
						"boolean",
						["get", "isOwn"],
						false
					],
					["literal", [0, 25]],
					["literal", [0, -25]]
				],
				["literal", [0, 24]]
			],
			"icon-allow-overlap": true,
			"icon-ignore-placement": true,
			"symbol-sort-key": [
				"coalesce",
				["get", "sortKey"],
				1
			]
		}
	});
}
function clearFamilyMarkerSource(map) {
	if (!map) return;
	map.getSource(FAMILY_MARKERS_SOURCE_ID)?.setData({
		type: "FeatureCollection",
		features: []
	});
}
// src/features/chat/SharedLocationMap.tsx
var import_jsx_runtime = require_jsx_runtime();
kz(maplibre_gl_worker_default);
function LocationFreshnessText({ capturedAt, pausedText, fallbackText, freshnessOptions, className }) {
	const [, setTick] = (0, import_react.useState)(0);
	(0, import_react.useEffect)(() => {
		if (pausedText || !capturedAt) return;
		let timerId = null;
		let active = true;
		const scheduleNext = () => {
			if (!active) return;
			if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
			const delayMs = getLocationFreshnessRefreshDelayMs(capturedAt, Date.now());
			if (delayMs === null) return;
			timerId = window.setTimeout(() => {
				if (!active) return;
				setTick((value) => value + 1 & 2147483647);
				scheduleNext();
			}, delayMs);
		};
		const handleVisibilityChange = () => {
			if (typeof document !== "undefined" && document.visibilityState === "visible") {
				if (timerId !== null) {
					window.clearTimeout(timerId);
					timerId = null;
				}
				setTick((value) => value + 1 & 2147483647);
				scheduleNext();
			} else if (timerId !== null) {
				window.clearTimeout(timerId);
				timerId = null;
			}
		};
		scheduleNext();
		if (typeof document !== "undefined") document.addEventListener("visibilitychange", handleVisibilityChange);
		return () => {
			active = false;
			if (timerId !== null) window.clearTimeout(timerId);
			if (typeof document !== "undefined") document.removeEventListener("visibilitychange", handleVisibilityChange);
		};
	}, [capturedAt, pausedText]);
	const text = pausedText ? pausedText : capturedAt ? formatLocationFreshnessLabel(capturedAt, Date.now(), freshnessOptions) : fallbackText;
	return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
		className,
		children: text
	});
}
function SharedLocationMap({ theme, currentUserId, session, familyMode, locations, isLoading, isPublishing, permissionStatus = "unknown", error, diagnostics = INITIAL_SHARED_LOCATION_DIAGNOSTICS, isEnding = false, onEndLocationShare, pauseStates = {}, isOwnLocationPaused = false, onSetLocationPaused, messages = [], isSending = false, onSendMessage, onDeleteMessage, currentConversationId, onBack, renderChatContent, onChatPopupOpenChange }) {
	const isFamilyMode = Boolean(familyMode);
	const isFamilyModeRef = (0, import_react.useRef)(isFamilyMode);
	isFamilyModeRef.current = isFamilyMode;
	const familyModeRef = (0, import_react.useRef)(familyMode);
	familyModeRef.current = familyMode;
	const currentUserIdRef = (0, import_react.useRef)(currentUserId);
	currentUserIdRef.current = currentUserId;
	const mapElementRef = (0, import_react.useRef)(null);
	const mapRef = (0, import_react.useRef)(null);
	const markersRef = (0, import_react.useRef)(/* @__PURE__ */ new Map());
	const markerHeadingElsRef = (0, import_react.useRef)(/* @__PURE__ */ new Map());
	const motionCoordinatorRef = (0, import_react.useRef)(new SharedMarkerMotionCoordinator());
	const markerRafIdRef = (0, import_react.useRef)(null);
	const latestTargetsRef = (0, import_react.useRef)([]);
	const latestValidLocationsRef = (0, import_react.useRef)([]);
	const latestFamilyFramesRef = (0, import_react.useRef)(/* @__PURE__ */ new Map());
	const lastFamilyMarkersRenderKeyRef = (0, import_react.useRef)("empty");
	const latestAccuracyParticipantsRef = (0, import_react.useRef)([]);
	const lastAccuracyRenderKeyRef = (0, import_react.useRef)("");
	const accuracyExpiryTimerRef = (0, import_react.useRef)(null);
	const autoFitCountRef = (0, import_react.useRef)(0);
	const userInteractedRef = (0, import_react.useRef)(false);
	const [tilesUnavailable, setTilesUnavailable] = (0, import_react.useState)(false);
	const [isOffline, setIsOffline] = (0, import_react.useState)(() => typeof navigator !== "undefined" ? !navigator.onLine : false);
	const [showRoute, setShowRoute] = (0, import_react.useState)(false);
	const [routeLoading, setRouteLoading] = (0, import_react.useState)(false);
	const [routeError, setRouteError] = (0, import_react.useState)(null);
	const [routeSummary, setRouteSummary] = (0, import_react.useState)(null);
	const [chatOpen, setChatOpen] = (0, import_react.useState)(false);
	const [unreadChatCount, setUnreadChatCount] = (0, import_react.useState)(0);
	const [chatDraft, setChatDraft] = (0, import_react.useState)("");
	const [replyTarget, setReplyTarget] = (0, import_react.useState)(null);
	const [, setActiveMessageId] = (0, import_react.useState)(null);
	const [, setSwipeDrag] = (0, import_react.useState)(null);
	const [pendingConfirm, setPendingConfirm] = (0, import_react.useState)(null);
	const routeRequestRef = (0, import_react.useRef)(null);
	const roadRouteCoordsRef = (0, import_react.useRef)(null);
	const lastRouteRequestRef = (0, import_react.useRef)(null);
	const chatListRef = (0, import_react.useRef)(null);
	const hasSeededChatMessagesRef = (0, import_react.useRef)(false);
	const seenChatMessageIdsRef = (0, import_react.useRef)(/* @__PURE__ */ new Set());
	const syncFamilyLocationMarkers = (frames) => {
		const map = mapRef.current;
		if (!map) return;
		const activeFamilyMode = familyModeRef.current;
		if (!activeFamilyMode) {
			if (lastFamilyMarkersRenderKeyRef.current !== "empty") {
				clearFamilyMarkerSource(map);
				lastFamilyMarkersRenderKeyRef.current = "empty";
			}
			return;
		}
		let source = map.getSource(FAMILY_MARKERS_SOURCE_ID);
		if (!source) {
			if (!map.isStyleLoaded()) return;
			installFamilyMarkerLayers(map);
			lastFamilyMarkersRenderKeyRef.current = "empty";
			source = map.getSource(FAMILY_MARKERS_SOURCE_ID);
			if (!source) return;
		}
		const resolvedFrames = frames ?? latestFamilyFramesRef.current;
		const peerLabel = activeFamilyMode.peerDisplayName || `@${activeFamilyMode.peerUsername || "member"}`;
		const isPeerPaused = Boolean(activeFamilyMode.isLocationPaused ?? activeFamilyMode.classification.status === "paused");
		const descriptors = resolveFamilyMarkerDescriptors({
			locations: latestValidLocationsRef.current,
			frames: resolvedFrames,
			currentUserId: currentUserIdRef.current,
			peerUserId: activeFamilyMode.peerUserId,
			peerLabel,
			isPeerPaused
		});
		ensureFamilyLabelBadgeImages(map, descriptors);
		const { nextRenderKey } = reconcileFamilyMarkerSource({
			source,
			previousRenderKey: lastFamilyMarkersRenderKeyRef.current,
			descriptors
		});
		lastFamilyMarkersRenderKeyRef.current = nextRenderKey;
	};
	const syncSharedAccuracyCircles = () => {
		const map = mapRef.current;
		if (!map) return;
		const accSrc = map.getSource("shared-accuracy-circles");
		if (!accSrc) return;
		const specs = resolveSharedParticipantAccuracyCircles({
			participants: latestAccuracyParticipantsRef.current,
			nowMs: Date.now()
		});
		const { nextRenderKey } = reconcileAccuracyCircleSource({
			source: accSrc,
			previousRenderKey: lastAccuracyRenderKeyRef.current,
			specs
		});
		lastAccuracyRenderKeyRef.current = nextRenderKey;
	};
	(0, import_react.useEffect)(() => {
		setPendingConfirm(null);
		autoFitCountRef.current = 0;
		userInteractedRef.current = false;
		roadRouteCoordsRef.current = null;
		if (markerRafIdRef.current !== null && typeof window !== "undefined") {
			window.cancelAnimationFrame(markerRafIdRef.current);
			markerRafIdRef.current = null;
		}
		if (accuracyExpiryTimerRef.current !== null && typeof window !== "undefined") {
			window.clearTimeout(accuracyExpiryTimerRef.current);
			accuracyExpiryTimerRef.current = null;
		}
		motionCoordinatorRef.current.resetAll();
		latestValidLocationsRef.current = [];
		latestFamilyFramesRef.current = /* @__PURE__ */ new Map();
		lastFamilyMarkersRenderKeyRef.current = "empty";
		latestAccuracyParticipantsRef.current = [];
		const map = mapRef.current;
		if (map) {
			clearFamilyMarkerSource(map);
			const accSrc = map.getSource("shared-accuracy-circles");
			const { nextRenderKey } = reconcileAccuracyCircleSource({
				source: accSrc,
				previousRenderKey: lastAccuracyRenderKeyRef.current,
				specs: []
			});
			lastAccuracyRenderKeyRef.current = nextRenderKey;
		} else lastAccuracyRenderKeyRef.current = "empty";
	}, [session?.sessionId, familyMode?.peerUserId]);
	(0, import_react.useEffect)(() => {
		if (typeof window === "undefined") return;
		const handleOnline = () => {
			setIsOffline(false);
			setTilesUnavailable(false);
		};
		const handleOffline = () => {
			setIsOffline(true);
		};
		window.addEventListener("online", handleOnline);
		window.addEventListener("offline", handleOffline);
		return () => {
			window.removeEventListener("online", handleOnline);
			window.removeEventListener("offline", handleOffline);
		};
	}, []);
	const conversationMessages = (0, import_react.useMemo)(() => messages.filter((message) => message.conversationId === currentConversationId).slice().sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)), [messages, currentConversationId]);
	(0, import_react.useEffect)(() => {
		if (!hasSeededChatMessagesRef.current) {
			conversationMessages.forEach((message) => seenChatMessageIdsRef.current.add(message.id));
			hasSeededChatMessagesRef.current = true;
			return;
		}
		const incomingMessages = conversationMessages.filter((message) => message.senderId !== currentUserId && !seenChatMessageIdsRef.current.has(message.id));
		conversationMessages.forEach((message) => seenChatMessageIdsRef.current.add(message.id));
		if (chatOpen) setUnreadChatCount(0);
		else if (incomingMessages.length > 0) setUnreadChatCount((count) => count + incomingMessages.length);
	}, [
		conversationMessages,
		chatOpen,
		currentUserId
	]);
	(0, import_react.useEffect)(() => {
		if (!chatOpen || !chatListRef.current) return;
		chatListRef.current.scrollTo({
			top: chatListRef.current.scrollHeight,
			behavior: "smooth"
		});
	}, [chatOpen, conversationMessages.length]);
	(0, import_react.useEffect)(() => {
		onChatPopupOpenChange?.(chatOpen);
	}, [chatOpen, onChatPopupOpenChange]);
	(0, import_react.useEffect)(() => () => {
		onChatPopupOpenChange?.(false);
	}, [onChatPopupOpenChange]);
	const openMapChat = () => {
		conversationMessages.forEach((message) => seenChatMessageIdsRef.current.add(message.id));
		setUnreadChatCount(0);
		setChatOpen(true);
	};
	(0, import_react.useEffect)(() => {
		const container = mapElementRef.current;
		if (!container) return;
		const map = new PR({
			container,
			center: [0, 20],
			zoom: 2,
			attributionControl: { compact: true },
			style: {
				version: 8,
				sources: { osm: {
					type: "raster",
					tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
					tileSize: 256,
					attribution: "© OpenStreetMap contributors"
				} },
				layers: [{
					id: "osm-base",
					type: "raster",
					source: "osm",
					paint: theme === "dark" ? {
						"raster-brightness-min": .02,
						"raster-brightness-max": .34,
						"raster-contrast": .35,
						"raster-saturation": -.65
					} : {
						"raster-brightness-min": 0,
						"raster-brightness-max": 1,
						"raster-contrast": 0,
						"raster-saturation": 0
					}
				}]
			}
		});
		mapRef.current = map;
		container.__maplibreMap = map;
		map.once("load", () => {
			map.resize();
		});
		map.on("dragstart", () => {
			userInteractedRef.current = true;
		});
		map.on("zoomstart", (event) => {
			if (event.originalEvent) userInteractedRef.current = true;
		});
		map.on("error", (event) => {
			if (event.sourceId === "osm") setTilesUnavailable(true);
		});
		map.on("sourcedata", (event) => {
			if (event.sourceId === "osm" && event.isSourceLoaded) setTilesUnavailable(false);
		});
		const rafId = window.requestAnimationFrame(() => {
			map.resize();
		});
		const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
			map.resize();
		}) : null;
		resizeObserver?.observe(container);
		return () => {
			if (markerRafIdRef.current !== null && typeof window !== "undefined") {
				window.cancelAnimationFrame(markerRafIdRef.current);
				markerRafIdRef.current = null;
			}
			if (accuracyExpiryTimerRef.current !== null && typeof window !== "undefined") {
				window.clearTimeout(accuracyExpiryTimerRef.current);
				accuracyExpiryTimerRef.current = null;
			}
			motionCoordinatorRef.current.resetAll();
			latestValidLocationsRef.current = [];
			latestFamilyFramesRef.current = /* @__PURE__ */ new Map();
			lastFamilyMarkersRenderKeyRef.current = "empty";
			markerHeadingElsRef.current.clear();
			window.cancelAnimationFrame(rafId);
			resizeObserver?.disconnect();
			markersRef.current.forEach((marker) => marker.remove());
			markersRef.current.clear();
			delete container.__maplibreMap;
			map.remove();
			mapRef.current = null;
		};
	}, []);
	(0, import_react.useEffect)(() => {
		const map = mapRef.current;
		if (!map) return;
		const applyTheme = () => {
			if (!map.getLayer("osm-base")) return;
			map.setPaintProperty("osm-base", "raster-brightness-min", theme === "dark" ? .02 : 0);
			map.setPaintProperty("osm-base", "raster-brightness-max", theme === "dark" ? .34 : 1);
			map.setPaintProperty("osm-base", "raster-contrast", theme === "dark" ? .35 : 0);
			map.setPaintProperty("osm-base", "raster-saturation", theme === "dark" ? -.65 : 0);
		};
		if (map.isStyleLoaded()) applyTheme();
		else map.once("load", applyTheme);
	}, [theme]);
	const applySharedMarkerFrames = (frames) => {
		if (isFamilyModeRef.current) {
			latestFamilyFramesRef.current = new Map(frames);
			syncFamilyLocationMarkers(frames);
			return;
		}
		frames.forEach((frame, userId) => {
			const marker = markersRef.current.get(userId);
			if (marker) {
				const current = marker.getLngLat();
				if (current.lat !== frame.latitude || current.lng !== frame.longitude) marker.setLngLat([frame.longitude, frame.latitude]);
			}
			const headingEl = markerHeadingElsRef.current.get(userId);
			if (headingEl) {
				if (frame.hasHeading && frame.headingDegrees !== null) {
					headingEl.style.opacity = "1";
					headingEl.style.transform = `rotate(${frame.headingDegrees.toFixed(1)}deg)`;
				} else headingEl.style.opacity = "0";
			}
		});
	};
	(0, import_react.useEffect)(() => {
		if (typeof document === "undefined") return;
		const handleVisibilityChange = () => {
			if (document.visibilityState !== "visible") return;
			if (markerRafIdRef.current !== null && typeof window !== "undefined") {
				window.cancelAnimationFrame(markerRafIdRef.current);
				markerRafIdRef.current = null;
			}
			const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
			motionCoordinatorRef.current.reconcileOnResume(latestTargetsRef.current, nowMs);
			const { frames } = motionCoordinatorRef.current.stepAll(nowMs);
			applySharedMarkerFrames(frames);
		};
		document.addEventListener("visibilitychange", handleVisibilityChange);
		return () => {
			document.removeEventListener("visibilitychange", handleVisibilityChange);
		};
	}, []);
	(0, import_react.useEffect)(() => {
		const map = mapRef.current;
		if (!map) return;
		const rawValidLocations = locations.filter((location) => isValidCoordinatePair(location.latitude, location.longitude));
		let validLocations = rawValidLocations;
		if (isFamilyMode) {
			if (markersRef.current.size > 0) {
				markersRef.current.forEach((marker) => marker.remove());
				markersRef.current.clear();
				markerHeadingElsRef.current.clear();
			}
			const allowedFamilyIds = /* @__PURE__ */ new Set();
			if (currentUserId) allowedFamilyIds.add(currentUserId);
			if (familyMode?.peerUserId) allowedFamilyIds.add(familyMode.peerUserId);
			validLocations = rawValidLocations.filter((location) => {
				const keep = allowedFamilyIds.has(location.userId);
				if (!keep) motionCoordinatorRef.current.removeUser(location.userId);
				return keep;
			});
		} else {
			const visibleIds = new Set(validLocations.map((location) => location.userId));
			markersRef.current.forEach((marker, userId) => {
				if (!visibleIds.has(userId)) {
					marker.remove();
					markersRef.current.delete(userId);
					markerHeadingElsRef.current.delete(userId);
					motionCoordinatorRef.current.removeUser(userId);
				}
			});
		}
		latestValidLocationsRef.current = validLocations;
		const accuracyParticipants = [];
		const targets = validLocations.map((location) => {
			const parsedCaptured = Date.parse(location.capturedAt);
			const parsedUpdated = Date.parse(location.updatedAt);
			const authoritativeTimestampMs = Number.isFinite(parsedCaptured) && parsedCaptured > 0 ? parsedCaptured : Number.isFinite(parsedUpdated) && parsedUpdated > 0 ? parsedUpdated : null;
			const timestampMs = authoritativeTimestampMs ?? Date.now();
			const userPaused = familyMode ? location.userId !== currentUserId && Boolean(familyMode.isLocationPaused ?? familyMode.classification.status === "paused") : Boolean(location.userId === currentUserId && isOwnLocationPaused || session && pauseStates[`${session.sessionId}:${location.userId}`]);
			const participantStatus = familyMode && location.userId !== currentUserId ? familyMode.classification.status : null;
			accuracyParticipants.push({
				userId: location.userId,
				isOwn: location.userId === currentUserId,
				latitude: location.latitude,
				longitude: location.longitude,
				accuracyMeters: location.accuracyMeters,
				timestampMs: authoritativeTimestampMs,
				isPaused: userPaused,
				status: participantStatus
			});
			return {
				userId: location.userId,
				latitude: location.latitude,
				longitude: location.longitude,
				accuracyMeters: location.accuracyMeters,
				headingDegrees: location.heading,
				speedMps: location.speedMetersPerSecond,
				timestampMs,
				isPaused: userPaused
			};
		});
		latestTargetsRef.current = targets;
		latestAccuracyParticipantsRef.current = accuracyParticipants;
		syncSharedAccuracyCircles();
		if (accuracyExpiryTimerRef.current !== null && typeof window !== "undefined") {
			window.clearTimeout(accuracyExpiryTimerRef.current);
			accuracyExpiryTimerRef.current = null;
		}
		const wallNowMs = Date.now();
		let earliestExpiryDelayMs = null;
		for (const participant of accuracyParticipants) if (!participant.isPaused && typeof participant.timestampMs === "number" && participant.timestampMs > 0) {
			const delayMs = participant.timestampMs + DEFAULT_ACCURACY_STALE_AGE_MS - wallNowMs;
			if (delayMs > 0 && (earliestExpiryDelayMs === null || delayMs < earliestExpiryDelayMs)) earliestExpiryDelayMs = delayMs;
		}
		if (earliestExpiryDelayMs !== null && typeof window !== "undefined") accuracyExpiryTimerRef.current = window.setTimeout(() => {
			accuracyExpiryTimerRef.current = null;
			syncSharedAccuracyCircles();
		}, earliestExpiryDelayMs + 50);
		const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
		motionCoordinatorRef.current.updateUsers(targets, nowMs);
		const initialStep = motionCoordinatorRef.current.stepAll(nowMs);
		if (!isFamilyMode) {
			const offsets = computeOverlappingMarkerOffsets(validLocations.find((item) => item.userId === currentUserId), validLocations.find((item) => item.userId !== currentUserId));
			validLocations.forEach((location) => {
				const own = location.userId === currentUserId;
				const peerLabel = session?.peerDisplayName || `@${session?.peerUsername ?? "peer"}`;
				const labelText = own ? "You" : peerLabel;
				const offset = own ? offsets.own : offsets.peer;
				const frame = initialStep.frames.get(location.userId);
				const initialLng = frame ? frame.longitude : location.longitude;
				const initialLat = frame ? frame.latitude : location.latitude;
				let marker = markersRef.current.get(location.userId);
				if (!marker) {
					const element = document.createElement("div");
					element.className = "w-6 h-6 flex items-center justify-center pointer-events-none relative";
					element.dataset.testid = own ? "shared-map-marker-own" : "shared-map-marker-peer";
					const headingRing = document.createElement("div");
					headingRing.dataset.role = "marker-heading";
					headingRing.className = "absolute inset-0 flex items-start justify-center transition-opacity duration-150";
					headingRing.style.opacity = "0";
					const arrow = document.createElement("div");
					arrow.className = `w-0 h-0 -mt-2 border-l-[5px] border-r-[5px] border-b-[8px] border-l-transparent border-r-transparent ${own ? "border-b-blue-600" : "border-b-emerald-500"} drop-shadow`;
					headingRing.appendChild(arrow);
					const pin = document.createElement("div");
					pin.className = `w-5 h-5 rounded-full border-[3px] border-white shadow-lg relative z-[1] ${own ? "bg-blue-600" : "bg-emerald-500"}`;
					const label = document.createElement("span");
					label.className = "absolute top-full mt-1 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-lg text-[11px] font-semibold text-white bg-slate-950/85 whitespace-nowrap shadow-md";
					label.dataset.role = "marker-label";
					label.textContent = labelText;
					element.append(headingRing, pin, label);
					marker = new ZR({
						element,
						anchor: "center",
						offset
					}).setLngLat([initialLng, initialLat]).addTo(map);
					marker.getElement().style.zIndex = own ? "2" : "1";
					markersRef.current.set(location.userId, marker);
					markerHeadingElsRef.current.set(location.userId, headingRing);
				} else {
					const labelEl = marker.getElement().querySelector("[data-role=\"marker-label\"]");
					if (labelEl && labelEl.textContent !== labelText) labelEl.textContent = labelText;
					if (hasSharedMarkerOffsetChanged(marker.getOffset(), offset)) marker.setOffset(offset);
				}
			});
		}
		applySharedMarkerFrames(initialStep.frames);
		if (initialStep.hasActiveAnimations && markerRafIdRef.current === null && typeof window !== "undefined") {
			const tick = (frameNow) => {
				const nowMs = typeof performance !== "undefined" ? performance.now() : frameNow;
				const stepped = motionCoordinatorRef.current.stepAll(nowMs);
				applySharedMarkerFrames(stepped.frames);
				if (stepped.hasActiveAnimations) markerRafIdRef.current = window.requestAnimationFrame(tick);
				else markerRafIdRef.current = null;
			};
			markerRafIdRef.current = window.requestAnimationFrame(tick);
		}
		const autoFit = decideSharedMapAutoFit({
			previousFittedCount: autoFitCountRef.current,
			locations: validLocations,
			userInteracted: userInteractedRef.current
		});
		autoFitCountRef.current = autoFit.nextFittedCount;
		if (autoFit.decision.kind === "single") map.easeTo({
			center: autoFit.decision.center,
			zoom: autoFit.decision.zoom,
			duration: 450
		});
		else if (autoFit.decision.kind === "bounds") map.fitBounds(autoFit.decision.bounds, {
			padding: 90,
			maxZoom: 15,
			duration: 500
		});
	}, [
		currentUserId,
		familyMode?.classification.status,
		familyMode?.isLocationPaused,
		familyMode?.peerDisplayName,
		familyMode?.peerUserId,
		familyMode?.peerUsername,
		isFamilyMode,
		isOwnLocationPaused,
		locations,
		pauseStates,
		session?.peerDisplayName,
		session?.peerUsername,
		session?.sessionId
	]);
	(0, import_react.useEffect)(() => {
		const map = mapRef.current;
		if (!map) return;
		const installSharedOverlays = () => {
			if (!map.getSource("shared-accuracy-circles")) {
				map.addSource("shared-accuracy-circles", {
					type: "geojson",
					data: {
						type: "FeatureCollection",
						features: []
					}
				});
				map.addLayer({
					id: "shared-accuracy-fill",
					type: "fill",
					source: "shared-accuracy-circles",
					paint: ACCURACY_FILL_PAINT
				});
				map.addLayer({
					id: "shared-accuracy-stroke",
					type: "line",
					source: "shared-accuracy-circles",
					paint: ACCURACY_STROKE_PAINT
				});
				lastAccuracyRenderKeyRef.current = "empty";
			}
			if (!map.getSource("shared-road-route")) {
				map.addSource("shared-road-route", {
					type: "geojson",
					data: {
						type: "FeatureCollection",
						features: []
					}
				});
				map.addLayer({
					id: "shared-road-route-casing",
					type: "line",
					source: "shared-road-route",
					layout: {
						"line-cap": "round",
						"line-join": "round"
					},
					paint: {
						"line-color": "#ffffff",
						"line-width": 8,
						"line-opacity": .85
					}
				});
				map.addLayer({
					id: "shared-road-route-line",
					type: "line",
					source: "shared-road-route",
					layout: {
						"line-cap": "round",
						"line-join": "round"
					},
					paint: {
						"line-color": "#2563eb",
						"line-width": 5
					}
				});
			}
			if (isFamilyModeRef.current) {
				installFamilyMarkerLayers(map);
				lastFamilyMarkersRenderKeyRef.current = "empty";
			}
			syncSharedAccuracyCircles();
			syncFamilyLocationMarkers();
		};
		if (map.isStyleLoaded()) installSharedOverlays();
		else {
			map.once("style.load", installSharedOverlays);
			map.once("load", installSharedOverlays);
		}
		return () => {
			map.off("style.load", installSharedOverlays);
			map.off("load", installSharedOverlays);
		};
	}, []);
	const ownLocation = locations.find((item) => item.userId === currentUserId);
	const peerLocation = locations.find((item) => item.userId !== currentUserId);
	const latestLocationsRef = (0, import_react.useRef)({
		own: ownLocation,
		peer: peerLocation
	});
	latestLocationsRef.current = {
		own: ownLocation,
		peer: peerLocation
	};
	const hasBothLocations = Boolean(ownLocation && peerLocation);
	(0, import_react.useEffect)(() => {
		if (!showRoute || !hasBothLocations) {
			routeRequestRef.current?.abort();
			lastRouteRequestRef.current = null;
			roadRouteCoordsRef.current = null;
			const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
			motionCoordinatorRef.current.setRoadRouteCoordinates(null, nowMs);
			setRouteLoading(false);
			setRouteSummary(null);
			setRouteError(null);
			(mapRef.current?.getSource("shared-road-route"))?.setData({
				type: "FeatureCollection",
				features: []
			});
			return;
		}
		let active = true;
		const requestRoute = async () => {
			const latest = latestLocationsRef.current;
			if (!latest.own || !latest.peer) return;
			const previous = lastRouteRequestRef.current;
			if (previous && distanceBetweenCoordsMeters(previous.ownLat, previous.ownLng, latest.own.latitude, latest.own.longitude) < 75 && distanceBetweenCoordsMeters(previous.peerLat, previous.peerLng, latest.peer.latitude, latest.peer.longitude) < 75) return;
			routeRequestRef.current?.abort();
			const controller = new AbortController();
			routeRequestRef.current = controller;
			lastRouteRequestRef.current = {
				ownLat: latest.own.latitude,
				ownLng: latest.own.longitude,
				peerLat: latest.peer.latitude,
				peerLng: latest.peer.longitude,
				at: Date.now()
			};
			setRouteLoading(true);
			setRouteError(null);
			const coordinates = `${latest.own.longitude},${latest.own.latitude};${latest.peer.longitude},${latest.peer.latitude}`;
			try {
				const response = await fetch(`https://router.project-osrm.org/route/v1/driving/${coordinates}?overview=full&geometries=geojson&alternatives=true&steps=false`, { signal: controller.signal });
				if (!response.ok) throw new Error("Road routing service is unavailable.");
				const data = await response.json();
				if (!active || controller.signal.aborted) return;
				if (data.code !== "Ok" || !data.routes?.length) throw new Error("No drivable road route was found between these locations.");
				const route = [...data.routes].sort((a, b) => a.distance - b.distance)[0];
				roadRouteCoordsRef.current = route.geometry.coordinates;
				const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
				motionCoordinatorRef.current.setRoadRouteCoordinates(route.geometry.coordinates, nowMs);
				const map = mapRef.current;
				const applyRoute = () => {
					(map?.getSource("shared-road-route"))?.setData({
						type: "Feature",
						properties: {},
						geometry: route.geometry
					});
				};
				if (map?.isStyleLoaded() && map.getSource("shared-road-route")) applyRoute();
				else map?.once("load", () => {
					if (active && !controller.signal.aborted) applyRoute();
				});
				setRouteSummary(`${(route.distance / 1e3).toFixed(1)} km road route`);
				const bounds = [[Math.min(...route.geometry.coordinates.map((point) => point[0])), Math.min(...route.geometry.coordinates.map((point) => point[1]))], [Math.max(...route.geometry.coordinates.map((point) => point[0])), Math.max(...route.geometry.coordinates.map((point) => point[1]))]];
				mapRef.current?.fitBounds(bounds, {
					padding: 110,
					maxZoom: 15,
					duration: 450
				});
			} catch (err) {
				if (active && !controller.signal.aborted) {
					roadRouteCoordsRef.current = null;
					const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
					motionCoordinatorRef.current.setRoadRouteCoordinates(null, nowMs);
					setRouteError(err instanceof Error ? err.message : "Could not calculate a road route.");
				}
			} finally {
				if (active && !controller.signal.aborted) setRouteLoading(false);
			}
		};
		requestRoute();
		const intervalId = window.setInterval(() => void requestRoute(), 15e3);
		return () => {
			active = false;
			window.clearInterval(intervalId);
			routeRequestRef.current?.abort();
		};
	}, [showRoute, hasBothLocations]);
	const fitAll = () => {
		const map = mapRef.current;
		if (!map) return;
		userInteractedRef.current = false;
		const fitDecision = computeSharedMapBounds(locations);
		if (fitDecision.kind === "single") map.easeTo({
			center: fitDecision.center,
			zoom: fitDecision.zoom,
			duration: 400
		});
		else if (fitDecision.kind === "bounds") map.fitBounds(fitDecision.bounds, {
			padding: 90,
			maxZoom: 15,
			duration: 450
		});
	};
	const peerName = familyMode ? familyMode.peerDisplayName || `@${familyMode.peerUsername}` : session?.peerDisplayName || `@${session?.peerUsername ?? "friend"}`;
	const submitChat = async (event) => {
		event.preventDefault();
		const body = chatDraft.trim();
		if (!body || body.length > 2e3 || !onSendMessage || isSending) return;
		if (await onSendMessage(body, replyTarget?.id ?? null)) {
			setChatDraft("");
			setReplyTarget(null);
		}
	};
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", {
		className: "w3d-screen fixed inset-0 z-[120] bg-slate-100 dark:bg-slate-950 flex flex-col",
		"data-testid": familyMode ? "family-live-map" : "shared-location-map",
		children: [
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
				"aria-hidden": "true",
				className: "w3d-mobile-fade pointer-events-none absolute top-0 left-0 right-0 z-30 h-[10mm] min-h-[10mm] bg-[linear-gradient(to_bottom,rgba(51,65,85,0.35)_0%,rgba(51,65,85,0.35)_50%,transparent_100%)] dark:bg-[linear-gradient(to_bottom,rgba(30,41,59,0.45)_0%,rgba(30,41,59,0.45)_50%,transparent_100%)] backdrop-blur-xl shadow-[0_3px_14px_rgba(15,23,42,0.08)]"
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("header", {
				className: "relative z-20 shrink-0 px-3 pt-[calc(10mm+8px)] pb-2 flex items-center gap-2",
				children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
						type: "button",
						onClick: onBack,
						"aria-label": familyMode ? "Back" : "Back to conversation",
						className: "w3d-btn-pill w-11 h-11 rounded-full border border-white/70 dark:border-white/10 bg-white/76 dark:bg-slate-900/76 backdrop-blur-2xl shadow-[0_6px_20px_rgba(15,23,42,0.10)] flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-white/90 dark:hover:bg-slate-800 active:scale-95 transition-all shrink-0",
						"data-testid": "shared-map-back-btn",
						children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ArrowLeft, { className: "w-5 h-5" })
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "w3d-card-pill min-w-0 min-h-[46px] flex-1 px-3.5 rounded-full border border-white/70 dark:border-white/10 bg-white/76 dark:bg-slate-900/76 backdrop-blur-2xl shadow-[0_6px_20px_rgba(15,23,42,0.10)] flex flex-col justify-center",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("h2", {
							className: "text-[13px] font-semibold text-slate-900 dark:text-white leading-tight",
							children: familyMode ? "Family live map" : "Shared live map"
						}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
							className: "w3d-muted text-[10px] text-slate-500 dark:text-slate-400 truncate",
							children: familyMode ? `Viewing ${peerName} · ${familyMode.groupName}` : `You and ${peerName}`
						})]
					}),
					familyMode ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
						type: "button",
						disabled: familyMode.isRefreshing,
						onClick: familyMode.onRefresh,
						className: "w3d-btn-secondary shrink-0 min-h-[42px] px-3.5 rounded-full bg-white/85 dark:bg-slate-900/85 border border-white/70 dark:border-white/10 shadow-[0_6px_20px_rgba(15,23,42,0.10)] text-slate-800 dark:text-slate-100 hover:bg-white dark:hover:bg-slate-800 active:scale-[0.97] disabled:opacity-60 transition-all inline-flex items-center justify-center gap-1.5",
						"aria-label": "Refresh Family location",
						"data-testid": "family-map-refresh-btn",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(RefreshCw, { className: `w-3.5 h-3.5 ${familyMode.isRefreshing ? "animate-spin" : ""}` }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
							className: "text-[11px] font-semibold whitespace-nowrap",
							children: familyMode.isRefreshing ? "Refreshing…" : "Refresh"
						})]
					}) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
						type: "button",
						disabled: isEnding || !onEndLocationShare,
						onClick: () => {
							if (!onEndLocationShare || isEnding) return;
							setPendingConfirm({ kind: "end_sharing" });
						},
						className: "w3d-btn-danger-soft shrink-0 min-h-[42px] px-3.5 rounded-full bg-gradient-to-br from-rose-100/90 via-rose-200/65 to-white/35 dark:from-rose-500/30 dark:via-rose-600/20 dark:to-white/5 backdrop-blur-2xl border border-rose-300/75 dark:border-rose-300/30 shadow-[0_8px_24px_rgba(225,29,72,0.18),inset_0_1px_0_rgba(255,255,255,0.8)] text-rose-800 dark:text-rose-100 hover:from-rose-200/95 hover:via-rose-300/70 active:scale-[0.97] disabled:opacity-60 disabled:cursor-not-allowed transition-all inline-flex items-center justify-center gap-1.5",
						"aria-label": "End location sharing",
						"data-testid": "end-location-sharing-btn",
						children: [isEnding ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(LoaderCircle, { className: "w-3.5 h-3.5 animate-spin" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(MapPin, { className: "w-3.5 h-3.5" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
							className: "text-[11px] font-semibold whitespace-nowrap",
							children: isEnding ? "Ending…" : "End sharing"
						})]
					})
				]
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "w3d-map-well relative flex-1 min-h-0 overflow-hidden bg-slate-100 dark:bg-slate-900",
				children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						"aria-hidden": "true",
						className: "absolute inset-0 pointer-events-none opacity-40 dark:opacity-20 bg-[linear-gradient(to_right,rgba(148,163,184,0.22)_1px,transparent_1px),linear-gradient(to_bottom,rgba(148,163,184,0.22)_1px,transparent_1px)] bg-[length:36px_36px]"
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						className: "absolute inset-0",
						children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
							ref: mapElementRef,
							className: "w-full h-full"
						})
					}),
					(!familyMode && (permissionStatus === "denied" || diagnostics.gpsStage === "permission_denied" || diagnostics.gpsStage === "location_services_disabled" || permissionStatus === "approximate") || isOffline || tilesUnavailable) && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "absolute top-3 left-3 right-16 z-10 space-y-2 pointer-events-none",
						children: [
							!familyMode && (permissionStatus === "denied" || diagnostics.gpsStage === "permission_denied") && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
								role: "status",
								className: "w3d-status-danger p-2.5 rounded-xl bg-rose-50/95 dark:bg-rose-950/90 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100 shadow-md",
								children: "Location permission is blocked. Enable Location access in your device or browser settings to share your position."
							}),
							!familyMode && diagnostics.gpsStage === "location_services_disabled" && permissionStatus !== "denied" && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
								role: "status",
								className: "w3d-status-danger p-2.5 rounded-xl bg-rose-50/95 dark:bg-rose-950/90 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100 shadow-md",
								"data-testid": "shared-map-location-services-disabled-banner",
								children: "Device location services are off. Enable Location in system settings to share your position."
							}),
							!familyMode && permissionStatus === "approximate" && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
								role: "status",
								className: "w3d-status-warning p-2.5 rounded-xl bg-amber-50/95 dark:bg-amber-950/90 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-100 shadow-md",
								children: "Approximate location is enabled. Your friend may see a less precise position. Enable Precise location in Android app permissions for better accuracy."
							}),
							(isOffline || tilesUnavailable) && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								role: "status",
								className: "w3d-status-warning p-2.5 rounded-xl bg-amber-50/95 dark:bg-amber-950/90 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-100 flex items-center gap-2 shadow-md",
								children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(WifiOff, { className: "w-4 h-4 shrink-0" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: isOffline ? "You appear to be offline. Waiting for connection to resume live updates." : "Map tiles unavailable. Location coordinates may still update." })]
							})
						]
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
						type: "button",
						onClick: fitAll,
						className: "w3d-map-btn absolute right-3 top-3 z-10 w-11 h-11 rounded-xl bg-white/95 dark:bg-slate-900/95 border border-slate-200 dark:border-slate-700 shadow-md flex items-center justify-center",
						"aria-label": "Fit all shared locations",
						children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Crosshair, { className: "w3d-accent-icon w-5 h-5 text-blue-600 dark:text-blue-400" })
					}),
					(familyMode ? familyMode.classification.status === "paused" || !familyMode.classification.hasCoordinates || !peerLocation : locations.length === 0) && (familyMode ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "w3d-card absolute inset-x-5 top-1/2 -translate-y-1/2 z-10 mx-auto max-w-xs p-4 rounded-2xl bg-white/95 dark:bg-slate-900/95 border border-slate-200 dark:border-white/10 shadow-xl text-center",
						"data-testid": "shared-map-empty-overlay",
						children: [
							isLoading ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(LoaderCircle, { className: "w3d-accent-icon w-6 h-6 animate-spin mx-auto text-blue-600" }) : familyMode.classification.status === "paused" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Pause, { className: "w3d-warning-icon w-6 h-6 mx-auto text-amber-500" }) : familyMode.classification.status === "offline" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(WifiOff, { className: "w3d-warning-icon w-6 h-6 mx-auto text-amber-500" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(MapPin, { className: "w3d-muted w-6 h-6 mx-auto text-slate-400" }),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
								className: "mt-2 text-sm font-semibold text-slate-900 dark:text-white",
								children: familyMode.classification.label
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
								className: "w3d-muted mt-1 text-xs text-slate-600 dark:text-slate-300",
								children: familyMode.classification.description
							})
						]
					}) : (() => {
						const overlay = deriveSharedLocationOverlayNotice({
							isLoading,
							isOwnLocationPaused,
							permissionStatus,
							diagnostics
						});
						return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
							className: "w3d-card absolute inset-x-5 top-1/2 -translate-y-1/2 z-10 mx-auto max-w-xs p-4 rounded-2xl bg-white/95 dark:bg-slate-900/95 border border-slate-200 dark:border-white/10 shadow-xl text-center",
							"data-testid": "shared-map-empty-overlay",
							children: [
								overlay.tone === "loading" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(LoaderCircle, { className: "w3d-accent-icon w-6 h-6 animate-spin mx-auto text-blue-600" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(MapPin, { className: `w-6 h-6 mx-auto ${overlay.tone === "error" ? "w3d-danger-icon text-rose-500" : "w3d-muted text-slate-400"}` }),
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
									className: "mt-2 text-sm font-semibold text-slate-900 dark:text-white",
									children: overlay.title
								}),
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
									className: "w3d-muted mt-1 text-xs text-slate-600 dark:text-slate-300",
									children: overlay.description
								}),
								overlay.details.length > 1 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
									className: "mt-1.5 space-y-1",
									children: overlay.details.slice(1).map((detail) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
										className: "w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300",
										children: detail
									}, detail))
								})
							]
						});
					})())
				]
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)("footer", {
				className: "w3d-topbar w3d-topbar-footer shrink-0 p-3 pb-[max(12px,env(safe-area-inset-bottom))] bg-white/90 dark:bg-slate-900/95 backdrop-blur-xl border-t border-slate-200 dark:border-white/10 space-y-2",
				children: familyMode ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: `grid gap-2 ${familyMode.onTogglePause ? "grid-cols-3" : "grid-cols-2"}`,
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
								type: "button",
								disabled: !ownLocation || !peerLocation || familyMode.classification.status === "paused",
								onClick: () => setShowRoute((value) => !value),
								className: "w3d-status-info min-h-11 rounded-xl border border-blue-200 dark:border-blue-900 bg-blue-50/90 dark:bg-blue-950/50 text-blue-800 dark:text-blue-200 text-[11px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50",
								children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Route, { className: "w-4 h-4" }), routeLoading ? "Routing…" : showRoute ? "Hide route" : "Show route"]
							}),
							familyMode.onTogglePause && (() => {
								const paused = Boolean(familyMode.isLocationPaused ?? familyMode.classification.status === "paused");
								return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
									type: "button",
									disabled: Boolean(familyMode.isTogglingPause),
									onClick: () => {
										if (paused) familyMode.onTogglePause?.(false);
										else setPendingConfirm({
											kind: "family_pause",
											peerLabel: peerName
										});
									},
									className: `min-h-11 rounded-xl border text-[11px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50 ${paused ? "w3d-status-success border-emerald-200 dark:border-emerald-900 bg-emerald-50/90 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200" : "w3d-status-warning border-amber-200 dark:border-amber-900 bg-amber-50/90 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200"}`,
									"data-testid": "family-map-toggle-pause-btn",
									children: [familyMode.isTogglingPause ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(LoaderCircle, { className: "w-4 h-4 animate-spin" }) : paused ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Play, { className: "w-4 h-4" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Pause, { className: "w-4 h-4" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: familyMode.isTogglingPause ? paused ? "Resuming…" : "Pausing…" : paused ? "Resume Location" : "Pause Location" })]
								});
							})(),
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
								type: "button",
								onClick: openMapChat,
								className: "w3d-status-success relative min-h-11 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/90 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200 text-[11px] font-semibold flex items-center justify-center gap-1.5",
								"data-testid": "family-map-chat-btn",
								children: [
									/* @__PURE__ */ (0, import_jsx_runtime.jsx)(MessageCircle, { className: "w-4 h-4" }),
									"Chat",
									unreadChatCount > 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
										className: "w3d-badge-danger absolute -top-1.5 -right-1.5 min-w-5 h-5 px-1 rounded-full bg-rose-600 text-white text-[10px] leading-5 text-center shadow-md",
										children: unreadChatCount > 99 ? "99+" : unreadChatCount
									})
								]
							})
						]
					}),
					familyMode.normalLocationShare && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "w3d-status-info rounded-xl px-3 py-2 border border-blue-200 dark:border-blue-900/60 bg-blue-50/85 dark:bg-blue-950/45 flex items-center justify-between gap-2",
						"data-testid": "family-map-normal-share-banner",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", {
							className: "text-[11px] font-medium text-blue-950 dark:text-blue-100 truncate",
							children: ["Chat location share active with ", peerName]
						}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
							type: "button",
							disabled: familyMode.normalLocationShare.isEnding,
							onClick: () => setPendingConfirm({
								kind: "family_end_normal_share",
								sessionId: familyMode.normalLocationShare.session.sessionId,
								peerLabel: peerName
							}),
							className: "w3d-btn-danger-soft min-h-[32px] px-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-[11px] font-semibold text-rose-700 dark:text-rose-200 inline-flex items-center gap-1 shrink-0 disabled:opacity-50",
							"data-testid": "family-map-end-normal-sharing-btn",
							children: [familyMode.normalLocationShare.isEnding ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(LoaderCircle, { className: "w-3 h-3 animate-spin" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(X, { className: "w-3 h-3" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: familyMode.normalLocationShare.isEnding ? "Ending…" : "End Sharing" })]
						})]
					}),
					routeError && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
						role: "status",
						className: "w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300",
						children: routeError
					}),
					routeSummary && showRoute && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
						className: "w3d-muted text-[10px] text-slate-500 dark:text-slate-400",
						children: [routeSummary, " · shortest among returned road alternatives"]
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: `rounded-2xl p-3 border space-y-1 ${familyMode.classification.status === "current" ? "w3d-status-success bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-900/60 text-emerald-950 dark:text-emerald-100" : familyMode.classification.status === "stale" || familyMode.classification.status === "offline" || familyMode.classification.status === "paused" ? "w3d-status-warning bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-900/60 text-amber-950 dark:text-amber-100" : "w3d-status-neutral bg-slate-100 dark:bg-slate-800/75 border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100"}`,
						"data-testid": "family-map-status-card",
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								className: "flex items-center justify-between gap-2",
								children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", {
									className: "text-xs font-semibold",
									"data-testid": "family-map-status-label",
									children: [
										peerName,
										" · ",
										familyMode.classification.label
									]
								}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
									className: "text-[11px] font-medium opacity-85",
									"data-testid": "family-map-age-label",
									children: familyMode.classification.status === "paused" ? "Paused" : formatRelativeAgeLabel(familyMode.classification.ageSeconds)
								})]
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
								className: "text-[11px] leading-relaxed opacity-90",
								children: familyMode.classification.description
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
								className: "text-[11px] font-medium opacity-85",
								"data-testid": "family-map-last-updated",
								children: familyMode.classification.status === "paused" ? `Paused at: ${formatExactTimestamp(familyMode.classification.lastUpdatedIso)}` : `Last update: ${formatExactTimestamp(familyMode.classification.lastUpdatedIso)}`
							})
						]
					}),
					error && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
						role: "status",
						className: "w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300",
						children: error
					})
				] }) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "grid grid-cols-3 gap-2",
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
								type: "button",
								disabled: !ownLocation || !peerLocation,
								onClick: () => setShowRoute((value) => !value),
								className: "w3d-status-info min-h-11 rounded-xl border border-blue-200 dark:border-blue-900 bg-blue-50/90 dark:bg-blue-950/50 text-blue-800 dark:text-blue-200 text-[11px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50",
								children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Route, { className: "w-4 h-4" }), routeLoading ? "Routing…" : showRoute ? "Hide route" : "Show route"]
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
								type: "button",
								disabled: !onSetLocationPaused,
								onClick: () => void onSetLocationPaused?.(!isOwnLocationPaused),
								className: "w3d-status-warning min-h-11 rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50/90 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 text-[11px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50",
								children: [isOwnLocationPaused ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Play, { className: "w-4 h-4" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Pause, { className: "w-4 h-4" }), isOwnLocationPaused ? "Continue" : "Pause"]
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
								type: "button",
								onClick: openMapChat,
								className: "w3d-status-success relative min-h-11 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/90 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200 text-[11px] font-semibold flex items-center justify-center gap-1.5",
								children: [
									/* @__PURE__ */ (0, import_jsx_runtime.jsx)(MessageCircle, { className: "w-4 h-4" }),
									"Chat",
									unreadChatCount > 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
										className: "w3d-badge-danger absolute -top-1.5 -right-1.5 min-w-5 h-5 px-1 rounded-full bg-rose-600 text-white text-[10px] leading-5 text-center shadow-md",
										children: unreadChatCount > 99 ? "99+" : unreadChatCount
									})
								]
							})
						]
					}),
					routeError && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
						role: "status",
						className: "w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300",
						children: routeError
					}),
					routeSummary && showRoute && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
						className: "w3d-muted text-[10px] text-slate-500 dark:text-slate-400",
						children: [routeSummary, " · shortest among returned road alternatives"]
					}),
					session && pauseStates[`${session.sessionId}:${session.peerUserId}`] && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
						className: "w3d-warning-text text-[10px] text-amber-700 dark:text-amber-300",
						children: [peerName, " paused location updates. Their last position remains visible."]
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "grid grid-cols-2 gap-2",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
							className: "w3d-status-info rounded-xl p-2.5 bg-blue-50 dark:bg-blue-950/50 border border-blue-100 dark:border-blue-900/60 min-w-0",
							children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
								className: "w3d-info-text text-[11px] font-semibold text-blue-800 dark:text-blue-200 truncate",
								children: "You"
							}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)(LocationFreshnessText, {
								capturedAt: ownLocation?.capturedAt,
								pausedText: isOwnLocationPaused ? "Paused · last position" : void 0,
								freshnessOptions: {
									isOffline,
									hasUploadError: Boolean(diagnostics.publishError && diagnostics.gpsStage === "active")
								},
								fallbackText: permissionStatus === "denied" || diagnostics.gpsStage === "permission_denied" ? "Location permission needed" : diagnostics.gpsStage === "location_services_disabled" ? "Location services are off" : diagnostics.gpsError ? diagnostics.gpsError.message : diagnostics.publishError ? diagnostics.publishRetrying ? `Retrying upload (${diagnostics.publishError.diagnosticTag ?? "network"})` : `Upload failed (${diagnostics.publishError.diagnosticTag ?? "error"})` : diagnostics.gpsStage === "signal_unavailable" ? "GPS signal unavailable" : diagnostics.gpsStage === "active" && isPublishing ? "Uploading GPS fix…" : isPublishing ? "Acquiring GPS…" : "No location yet",
								className: "w3d-info-text text-[10px] text-blue-700/80 dark:text-blue-300/80 truncate opacity-90"
							})]
						}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
							className: "w3d-status-success rounded-xl p-2.5 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-100 dark:border-emerald-900/60 min-w-0",
							children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
								className: "w3d-success-text text-[11px] font-semibold text-emerald-800 dark:text-emerald-200 truncate",
								children: peerName
							}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)(LocationFreshnessText, {
								capturedAt: peerLocation?.capturedAt,
								freshnessOptions: {
									isOffline,
									hasFetchError: Boolean(diagnostics.retrievalError)
								},
								fallbackText: diagnostics.retrievalError ? `Fetch failed (${diagnostics.retrievalError.diagnosticTag ?? "error"})` : diagnostics.retrievalStage === "empty" ? "No peer coordinates yet" : "Waiting for their GPS…",
								className: "w3d-success-text text-[10px] text-emerald-700/80 dark:text-emerald-300/80 truncate opacity-90"
							})]
						})]
					}),
					diagnostics.gpsError || diagnostics.publishError || diagnostics.retrievalError || diagnostics.pauseError ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						role: "status",
						className: "space-y-1",
						"data-testid": "shared-map-stage-errors",
						children: [
							diagnostics.gpsError && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
								className: "w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300",
								children: [
									"GPS: ",
									diagnostics.gpsError.message,
									diagnostics.gpsError.diagnosticTag ? ` (${diagnostics.gpsError.diagnosticTag})` : ""
								]
							}),
							diagnostics.publishError && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
								className: "w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300",
								children: [
									"Upload: ",
									diagnostics.publishError.message,
									diagnostics.publishError.diagnosticTag ? ` (${diagnostics.publishError.diagnosticTag})` : ""
								]
							}),
							diagnostics.retrievalError && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
								className: "w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300",
								children: [
									"Fetch: ",
									diagnostics.retrievalError.message,
									diagnostics.retrievalError.diagnosticTag ? ` (${diagnostics.retrievalError.diagnosticTag})` : ""
								]
							}),
							diagnostics.pauseError && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
								className: "w3d-warning-text text-[11px] text-amber-700 dark:text-amber-300",
								children: [
									"Pause sync: ",
									diagnostics.pauseError.message,
									diagnostics.pauseError.diagnosticTag ? ` (${diagnostics.pauseError.diagnosticTag})` : ""
								]
							})
						]
					}) : error && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
						role: "status",
						className: "w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300",
						children: error
					})
				] })
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
				"aria-hidden": !chatOpen,
				className: `w3d-modal-backdrop fixed inset-0 z-[140] bg-slate-950/10 flex items-end justify-center p-2 transition-opacity duration-300 ease-out ${chatOpen ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"}`,
				onMouseDown: (event) => {
					if (event.target === event.currentTarget) setChatOpen(false);
				},
				children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("section", {
					className: `w3d-card relative w-full max-w-4xl h-[min(62dvh,520px)] min-h-[320px] rounded-3xl overflow-hidden bg-white/80 dark:bg-slate-950/80 border border-white/70 dark:border-white/10 shadow-2xl origin-bottom transition-[opacity,transform] duration-300 ease-out ${chatOpen ? "opacity-100 translate-y-0 scale-100" : "opacity-0 translate-y-5 scale-[0.97]"}`,
					"data-testid": "shared-map-chat-popup",
					children: renderChatContent ? renderChatContent(() => setChatOpen(false)) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
						/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("header", {
							className: "w3d-divider-bottom px-4 py-3 border-b border-slate-200 dark:border-white/10 flex items-center gap-2",
							children: [
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)(MessageCircle, { className: "w3d-accent-icon w-4 h-4 text-blue-500" }),
								/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("strong", {
									className: "text-sm flex-1",
									children: ["Chat · ", peerName]
								}),
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: () => setChatOpen(false),
									"aria-label": "Close chat",
									className: "w3d-btn-ghost p-1 rounded-lg",
									children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(X, { className: "w-5 h-5" })
								})
							]
						}),
						/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
							ref: chatListRef,
							className: "flex-1 min-h-0 overflow-y-auto p-3 space-y-2",
							children: conversationMessages.map((message) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
								className: `flex flex-col ${message.senderId === currentUserId ? "items-end" : "items-start"}`,
								children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
									className: "w3d-chat-bubble-received max-w-[85%] rounded-2xl px-3 py-2 text-sm whitespace-pre-wrap break-words bg-slate-100 dark:bg-slate-800",
									children: message.body
								})
							}, message.id))
						}),
						/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("form", {
							onSubmit: (event) => void submitChat(event),
							className: "w3d-divider-top p-3 border-t border-slate-200 dark:border-white/10 flex gap-2",
							children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", {
								value: chatDraft,
								onChange: (event) => setChatDraft(event.target.value),
								maxLength: MESSAGE_MAX_LENGTH,
								placeholder: `Message ${peerName}`,
								className: "w3d-input flex-1 min-w-0 min-h-[42px] rounded-full px-4 text-sm bg-white/75 dark:bg-slate-900/75"
							}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
								type: "submit",
								disabled: !chatDraft.trim() || isSending,
								"aria-label": "Send message",
								className: "w3d-btn-primary w-10 h-10 rounded-full bg-blue-600 text-white flex items-center justify-center disabled:opacity-50",
								children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Send, { className: "w-4 h-4" })
							})]
						})
					] })
				})
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)(ConfirmDialog, {
				open: pendingConfirm !== null,
				title: pendingConfirm?.kind === "end_sharing" || pendingConfirm?.kind === "family_end_normal_share" ? "End live location sharing?" : pendingConfirm?.kind === "family_pause" ? `Pause Family location for ${pendingConfirm.peerLabel}?` : pendingConfirm?.kind === "delete_message" && pendingConfirm.forBoth ? "Delete message for both?" : "Delete message for you?",
				description: pendingConfirm?.kind === "end_sharing" ? "End live location sharing for both you and this friend? Live coordinates from this session are cleared immediately." : pendingConfirm?.kind === "family_end_normal_share" ? `Stop sharing your live location with ${pendingConfirm.peerLabel}? Coordinates from this chat session will be cleared immediately. Family membership and Family viewing stay active.` : pendingConfirm?.kind === "family_pause" ? `Temporarily pause Family location updates from ${pendingConfirm.peerLabel}? Stored coordinates will be hidden, Family membership and chat remain active, and you can resume at any time.` : pendingConfirm?.kind === "delete_message" && pendingConfirm.forBoth ? "Permanently delete this message for both accounts? This cannot be undone." : "Delete this message for you only?",
				confirmLabel: pendingConfirm?.kind === "end_sharing" ? "End sharing" : pendingConfirm?.kind === "family_end_normal_share" ? "End Sharing" : pendingConfirm?.kind === "family_pause" ? "Pause Location" : pendingConfirm?.kind === "delete_message" && pendingConfirm.forBoth ? "Delete for both" : "Delete",
				destructive: pendingConfirm?.kind === "end_sharing" || pendingConfirm?.kind === "family_end_normal_share" || pendingConfirm?.kind === "delete_message" && pendingConfirm.forBoth,
				onCancel: () => setPendingConfirm(null),
				onConfirm: () => {
					const action = pendingConfirm;
					setPendingConfirm(null);
					if (!action) return;
					if (action.kind === "end_sharing") {
						if (!onEndLocationShare || isEnding || !session) return;
						onEndLocationShare(session.sessionId).then((result) => {
							if (result) onBack();
						});
					} else if (action.kind === "family_end_normal_share") {
						if (!familyMode?.normalLocationShare || familyMode.normalLocationShare.isEnding) return;
						familyMode.normalLocationShare.onEnd(action.sessionId);
					} else if (action.kind === "family_pause") familyMode?.onTogglePause?.(true);
					else if (action.kind === "delete_message") onDeleteMessage?.(action.messageId, action.forBoth);
				}
			})
		]
	});
}
export { SharedLocationMap };
