import { B as ArrowLeft, D as WifiOff, H as require_react, N as Radio, O as UsersRound, T as require_jsx_runtime, U as __toESM, V as createLucideIcon, b as ConfirmDialog, c as maplibre_gl_worker_default, d as kz, f as GroupRideTransportIcon, g as resolveLobbyCapacitySummary, h as getTransportCategoryOption, k as Shield, l as PR, m as enforceLobbyParticipantCap, p as canManageLobby, t as INITIAL_GROUP_RIDE_TRACKING_STATUS, x as useAndroidBackHandler, z as Crosshair } from "./index-BCJHBmbR.js";
/**
* @license lucide-react v0.546.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
var ChevronDown = createLucideIcon("chevron-down", [["path", {
	d: "m6 9 6 6 6-6",
	key: "qrunsl"
}]]);
/**
* @license lucide-react v0.546.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
var ChevronUp = createLucideIcon("chevron-up", [["path", {
	d: "m18 15-6-6-6 6",
	key: "153udz"
}]]);
/**
* @license lucide-react v0.546.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
var CircleQuestionMark = createLucideIcon("circle-question-mark", [
	["circle", {
		cx: "12",
		cy: "12",
		r: "10",
		key: "1mglay"
	}],
	["path", {
		d: "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3",
		key: "1u773s"
	}],
	["path", {
		d: "M12 17h.01",
		key: "p32p05"
	}]
]);
/**
* @license lucide-react v0.546.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
var Coffee = createLucideIcon("coffee", [
	["path", {
		d: "M10 2v2",
		key: "7u0qdc"
	}],
	["path", {
		d: "M14 2v2",
		key: "6buw04"
	}],
	["path", {
		d: "M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h14a4 4 0 1 1 0 8h-1",
		key: "pwadti"
	}],
	["path", {
		d: "M6 2v2",
		key: "colzsn"
	}]
]);
/**
* @license lucide-react v0.546.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
var Fuel = createLucideIcon("fuel", [
	["path", {
		d: "M14 13h2a2 2 0 0 1 2 2v2a2 2 0 0 0 4 0v-6.998a2 2 0 0 0-.59-1.42L18 5",
		key: "1wtuz0"
	}],
	["path", {
		d: "M14 21V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v16",
		key: "e09ifn"
	}],
	["path", {
		d: "M2 21h13",
		key: "1x0fut"
	}],
	["path", {
		d: "M3 9h11",
		key: "1p7c0w"
	}]
]);
/**
* @license lucide-react v0.546.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
var OctagonAlert = createLucideIcon("octagon-alert", [
	["path", {
		d: "M12 16h.01",
		key: "1drbdi"
	}],
	["path", {
		d: "M12 8v4",
		key: "1got3b"
	}],
	["path", {
		d: "M15.312 2a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586l-4.688-4.688A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2z",
		key: "1fd625"
	}]
]);
// src/features/groupRide/GroupRideMapScreen.tsx
var import_react = /* @__PURE__ */ __toESM(require_react(), 1);
var import_jsx_runtime = require_jsx_runtime();
kz(maplibre_gl_worker_default);
var GROUP_RIDE_PARTICIPANTS_SOURCE_ID = "group-ride-participants";
var ALERT_OPTIONS = [
	{
		kind: "fuel",
		label: "Fuel",
		icon: Fuel,
		notice: "Fuel stop alerts activate once live convoy telemetry connects in Phase 5."
	},
	{
		kind: "break",
		label: "Break",
		icon: Coffee,
		notice: "Rest break alerts activate once live convoy telemetry connects in Phase 5."
	},
	{
		kind: "help",
		label: "Help",
		icon: CircleQuestionMark,
		notice: "Assistance alerts activate once live convoy telemetry connects in Phase 5."
	},
	{
		kind: "sos",
		label: "SOS",
		icon: OctagonAlert,
		notice: "SOS alert escalation activates in Phase 5. No emergency alert has been dispatched."
	}
];
var GroupRideMapScreen = ({ ride, currentUserId, theme, localRecordingActive = false, recordingError = null, trackingStatus = INITIAL_GROUP_RIDE_TRACKING_STATUS, onRequestLocationPermission, onRetryRecording, onBack, onEndRide, onLeaveRide }) => {
	const mapContainerRef = (0, import_react.useRef)(null);
	const mapRef = (0, import_react.useRef)(null);
	const [participantsOpen, setParticipantsOpen] = (0, import_react.useState)(false);
	const [followEnabled, setFollowEnabled] = (0, import_react.useState)(true);
	const [selectedParticipantId, setSelectedParticipantId] = (0, import_react.useState)(ride.participants[0]?.userId ?? null);
	const [statusFeedback, setStatusFeedback] = (0, import_react.useState)(null);
	const [sosConfirmOpen, setSosConfirmOpen] = (0, import_react.useState)(false);
	const [endConfirmOpen, setEndConfirmOpen] = (0, import_react.useState)(false);
	const [tilesUnavailable, setTilesUnavailable] = (0, import_react.useState)(false);
	const isLeader = canManageLobby(ride, currentUserId);
	const visibleParticipants = enforceLobbyParticipantCap(ride.participants, ride.maxParticipants);
	const capacity = resolveLobbyCapacitySummary(visibleParticipants.length, ride.maxParticipants);
	const transport = getTransportCategoryOption(ride.transportCategory);
	const selectedParticipant = visibleParticipants.find((p) => p.userId === selectedParticipantId) ?? null;
	const effectivePhase = trackingStatus.phase === "idle" && localRecordingActive ? "acquiring" : trackingStatus.phase;
	const statusPresentation = (() => {
		switch (effectivePhase) {
			case "active": return {
				badgeLabel: "GPS active",
				badgeClass: "text-emerald-800 dark:text-emerald-200 bg-emerald-50/90 dark:bg-emerald-950/60 border-emerald-200/80 dark:border-emerald-800/60",
				title: "Recording ride locally",
				description: trackingStatus.sampleCount > 0 ? `${trackingStatus.sampleCount} GPS ${trackingStatus.sampleCount === 1 ? "point" : "points"} saved on this device, separate from solo Journeys.` : "GPS signal active. Saving points locally on this device, separate from solo Journeys."
			};
			case "signal_unavailable": return {
				badgeLabel: "GPS unavailable",
				badgeClass: "text-amber-800 dark:text-amber-200 bg-amber-50/90 dark:bg-amber-950/60 border-amber-200/80 dark:border-amber-800/60 w3d-status-warning",
				title: "GPS signal unavailable",
				description: trackingStatus.lastError || "Waiting for GPS signal to recover. Already saved points remain safe on this device."
			};
			case "permission_missing": return {
				badgeLabel: "Permission needed",
				badgeClass: "text-rose-800 dark:text-rose-200 bg-rose-50/90 dark:bg-rose-950/60 border-rose-200/80 dark:border-rose-800/60",
				title: "Location permission required",
				description: trackingStatus.lastError || "Grant location permission so ChaTrack can record GPS points for this Group Ride locally."
			};
			case "location_disabled": return {
				badgeLabel: "Location off",
				badgeClass: "text-amber-800 dark:text-amber-200 bg-amber-50/90 dark:bg-amber-950/60 border-amber-200/80 dark:border-amber-800/60 w3d-status-warning",
				title: "Device location is off",
				description: trackingStatus.lastError || "Turn on device Location services to record GPS points for this Group Ride."
			};
			case "error": return {
				badgeLabel: "Recording error",
				badgeClass: "text-rose-800 dark:text-rose-200 bg-rose-50/90 dark:bg-rose-950/60 border-rose-200/80 dark:border-rose-800/60",
				title: "Local recording interrupted",
				description: recordingError || trackingStatus.lastError || "Group Ride GPS recording stopped unexpectedly. Tap Retry to resume."
			};
			case "stopped": return {
				badgeLabel: "Stopped",
				badgeClass: "text-slate-700 dark:text-slate-200 bg-slate-100/90 dark:bg-slate-800/80 border-slate-200/80 dark:border-slate-700",
				title: "Local recording stopped",
				description: trackingStatus.sampleCount > 0 ? `Saved ${trackingStatus.sampleCount} GPS ${trackingStatus.sampleCount === 1 ? "point" : "points"} locally on this device.` : "Group Ride tracking is currently stopped."
			};
			default: return {
				badgeLabel: "GPS waiting",
				badgeClass: "text-amber-800 dark:text-amber-200 bg-amber-50/90 dark:bg-amber-950/60 border-amber-200/80 dark:border-amber-800/60 w3d-status-warning",
				title: "Waiting for live GPS & group sync",
				description: localRecordingActive ? "Local recording is armed and will save points as soon as a GPS fix arrives." : "Ride membership is active. Local GPS recording starts once location tracking confirms."
			};
		}
	})();
	useAndroidBackHandler(() => {
		if (participantsOpen) {
			setParticipantsOpen(false);
			return true;
		}
		onBack();
		return true;
	}, true, 25);
	(0, import_react.useEffect)(() => {
		const container = mapContainerRef.current;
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
		const installRiderLayers = () => {
			if (!map.getSource("group-ride-participants")) map.addSource(GROUP_RIDE_PARTICIPANTS_SOURCE_ID, {
				type: "geojson",
				data: {
					type: "FeatureCollection",
					features: []
				}
			});
			if (!map.getLayer("group-ride-participant-circles")) map.addLayer({
				id: "group-ride-participant-circles",
				type: "circle",
				source: GROUP_RIDE_PARTICIPANTS_SOURCE_ID,
				paint: {
					"circle-radius": 8.5,
					"circle-color": "#2563EB",
					"circle-stroke-width": 3,
					"circle-stroke-color": "#FFFFFF"
				}
			});
		};
		map.once("load", () => {
			map.resize();
			installRiderLayers();
		});
		map.on("dragstart", () => {
			setFollowEnabled(false);
		});
		map.on("error", (event) => {
			if (event.sourceId === "osm") setTilesUnavailable(true);
		});
		map.on("sourcedata", (event) => {
			if (event.sourceId === "osm" && event.isSourceLoaded) setTilesUnavailable(false);
		});
		const rafId = window.requestAnimationFrame(() => map.resize());
		const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => map.resize()) : null;
		resizeObserver?.observe(container);
		return () => {
			window.cancelAnimationFrame(rafId);
			resizeObserver?.disconnect();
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
	const handleFollowRecenter = () => {
		setFollowEnabled(true);
		setStatusFeedback("Follow mode armed. Waiting for native GPS coordinates in the next implementation phase.");
	};
	const handleAlertAction = (kind) => {
		if (kind === "sos") {
			setSosConfirmOpen(true);
			return;
		}
		const found = ALERT_OPTIONS.find((item) => item.kind === kind);
		if (found) setStatusFeedback(found.notice);
	};
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", {
		className: "w3d-screen fixed inset-0 z-[120] bg-slate-100 dark:bg-slate-950 flex flex-col",
		"data-testid": "group-ride-live-screen",
		children: [
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("header", {
				className: "relative z-20 shrink-0 px-3 pt-[calc(env(safe-area-inset-top,0px)+12px)] pb-2.5 flex items-center gap-2.5 bg-white/75 dark:bg-slate-900/80 backdrop-blur-xl border-b border-white/70 dark:border-white/10 w3d-topbar",
				children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
						type: "button",
						onClick: onBack,
						"aria-label": "Back to Ride Lobby",
						className: "w3d-btn-pill w-11 h-11 rounded-full border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 shadow-sm flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 active:scale-95 transition-all shrink-0",
						"data-testid": "group-ride-live-back-btn",
						children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ArrowLeft, { className: "w-5 h-5" })
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "min-w-0 flex-1",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
							className: "flex items-center gap-2",
							children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h1", {
								className: "text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate",
								children: ride.name
							})
						}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
							className: "w3d-muted text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 truncate",
							children: [
								transport.label,
								" · ",
								isLeader ? "Leader" : "Rider",
								" · Sweep: ",
								ride.sweepUserId ? "Assigned" : "Unassigned",
								" · ",
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
									className: "font-mono tabular-nums",
									children: capacity.label
								})
							]
						})]
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: `shrink-0 flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-1.5 rounded-xl border ${statusPresentation.badgeClass}`,
						"data-testid": "group-ride-gps-connection-status",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Radio, { className: "w-3.5 h-3.5 shrink-0" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
							className: "whitespace-nowrap",
							children: statusPresentation.badgeLabel
						})]
					})
				]
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "relative flex-1 min-h-0 overflow-hidden bg-slate-200 dark:bg-slate-900",
				children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						ref: mapContainerRef,
						className: "w-full h-full",
						"data-testid": "group-ride-map-canvas"
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "absolute top-3 left-3 right-16 z-10 space-y-2 pointer-events-none",
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								role: "status",
								className: "w3d-card pointer-events-auto max-w-md rounded-2xl border border-white/80 dark:border-white/10 bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl shadow-lg p-3 text-xs text-slate-700 dark:text-slate-200",
								"data-testid": "group-ride-waiting-state",
								children: [
									/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
										className: "font-semibold text-slate-900 dark:text-white",
										children: statusPresentation.title
									}),
									/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
										className: "w3d-muted mt-0.5 leading-relaxed text-slate-600 dark:text-slate-400",
										children: statusPresentation.description
									}),
									localRecordingActive && effectivePhase !== "active" && effectivePhase !== "permission_missing" && effectivePhase !== "location_disabled" && effectivePhase !== "error" && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
										className: "mt-1.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300",
										"data-testid": "group-ride-local-recording-status",
										children: "Saving ride locally on this device (separate from solo Journeys)"
									}),
									effectivePhase === "permission_missing" && onRequestLocationPermission && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
										className: "mt-2 flex items-center gap-2",
										children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
											type: "button",
											onClick: onRequestLocationPermission,
											className: "min-h-[34px] px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold",
											"data-testid": "group-ride-request-location-permission-btn",
											children: "Enable Location"
										})
									}),
									(effectivePhase === "location_disabled" || !localRecordingActive && recordingError && effectivePhase !== "permission_missing") && onRetryRecording && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
										className: "mt-2 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50/90 dark:bg-rose-950/60 p-2 flex items-center justify-between gap-2 text-[11px] text-rose-800 dark:text-rose-200",
										role: "alert",
										"data-testid": "group-ride-local-recording-error",
										children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
											className: "min-w-0 flex-1",
											children: recordingError || trackingStatus.lastError || "Tap Retry once Location is enabled."
										}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
											type: "button",
											onClick: onRetryRecording,
											className: "shrink-0 min-h-[32px] px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold",
											"data-testid": "group-ride-local-recording-retry-btn",
											children: "Retry"
										})]
									})
								]
							}),
							tilesUnavailable && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								role: "status",
								className: "w3d-status-warning max-w-md rounded-2xl border border-amber-200 dark:border-amber-800 bg-amber-50/95 dark:bg-amber-950/90 p-2.5 text-xs text-amber-900 dark:text-amber-100 flex items-center gap-2 shadow-md",
								children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(WifiOff, { className: "w-4 h-4 shrink-0" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "Map tiles unavailable offline. Coordinate layers remain ready." })]
							}),
							statusFeedback && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
								role: "status",
								className: "w3d-status-info pointer-events-auto max-w-md rounded-2xl border border-blue-200/80 dark:border-blue-800/70 bg-blue-50/95 dark:bg-blue-950/90 p-2.5 text-xs text-blue-950 dark:text-blue-100 shadow-md",
								"data-testid": "group-ride-action-feedback",
								children: statusFeedback
							})
						]
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
						type: "button",
						onClick: handleFollowRecenter,
						"aria-pressed": followEnabled,
						"aria-label": "Follow and recenter map",
						className: `w3d-map-btn absolute right-3 top-3 z-10 w-11 h-11 rounded-2xl border shadow-md flex items-center justify-center transition-colors ${followEnabled ? "bg-blue-600 text-white border-blue-500" : "bg-white/95 dark:bg-slate-900/95 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700"}`,
						"data-testid": "group-ride-follow-btn",
						children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Crosshair, { className: "w-5 h-5" })
					}),
					participantsOpen && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("aside", {
						"aria-label": "Ride participants",
						className: "w3d-card absolute inset-x-3 bottom-3 z-20 md:left-auto md:right-3 md:w-96 max-h-[65%] rounded-3xl border border-white/80 dark:border-white/10 bg-white/95 dark:bg-slate-900/95 backdrop-blur-2xl shadow-2xl flex flex-col overflow-hidden",
						"data-testid": "group-ride-participant-panel",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
							className: "px-4 py-3 border-b border-slate-200/70 dark:border-slate-800 w3d-divider-bottom flex items-center justify-between gap-2",
							children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("h2", {
								className: "text-sm font-bold text-slate-900 dark:text-white",
								children: [
									"Participants (",
									capacity.label,
									")"
								]
							}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
								className: "w3d-muted text-[11px] text-slate-500 dark:text-slate-400",
								children: "Leader & sweep roles · Select a rider for details"
							})] }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
								type: "button",
								onClick: () => setParticipantsOpen(false),
								"aria-label": "Collapse participant panel",
								className: "w3d-btn-secondary w-11 h-11 rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800",
								children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ChevronDown, { className: "w-5 h-5" })
							})]
						}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
							className: "p-3 overflow-y-auto space-y-2",
							children: [visibleParticipants.map((participant) => {
								const isSelected = participant.userId === selectedParticipant?.userId;
								const pTransport = getTransportCategoryOption(participant.transportCategory);
								return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
									type: "button",
									onClick: () => setSelectedParticipantId(participant.userId),
									className: `w-full min-h-[52px] p-3 rounded-2xl border text-left transition-all flex items-center gap-3 ${isSelected ? "w3d-row-selected border-blue-500 bg-blue-50/90 dark:bg-blue-950/60" : "w3d-row-card border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-slate-950/50"}`,
									"data-testid": `live-participant-row-${participant.userId}`,
									children: [
										/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
											className: "w3d-surface-secondary w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0",
											children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(GroupRideTransportIcon, {
												category: participant.transportCategory,
												className: "w-4 h-4"
											})
										}),
										/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
											className: "min-w-0 flex-1",
											children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
												className: "text-xs sm:text-sm font-semibold text-slate-900 dark:text-white truncate",
												children: [participant.displayName, participant.isCurrentUser && participant.displayName !== "You" ? " (You)" : ""]
											}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
												className: "w3d-muted text-[11px] text-slate-500 dark:text-slate-400 truncate",
												children: [
													participant.role === "leader" ? "Leader" : participant.role === "sweep" ? "Sweep" : "Rider",
													" · ",
													pTransport.shortLabel
												]
											})]
										}),
										participant.role === "leader" && /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Shield, { className: "w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" })
									]
								}, participant.userId);
							}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
								className: "w3d-surface-secondary rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/70 p-3 text-xs space-y-1",
								"data-testid": "group-ride-selected-participant-info",
								children: selectedParticipant ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
									/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
										className: "font-semibold text-slate-900 dark:text-white",
										children: ["Selected: ", selectedParticipant.displayName]
									}),
									/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", {
										className: "w3d-muted text-slate-600 dark:text-slate-300",
										children: [
											"Role: ",
											selectedParticipant.role === "leader" ? "Ride Leader" : selectedParticipant.role === "sweep" ? "Sweep" : "Rider",
											" · Vehicle: ",
											getTransportCategoryOption(selectedParticipant.transportCategory).label
										]
									}),
									/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
										className: "w3d-muted text-slate-500 dark:text-slate-400",
										children: "Telemetry: Waiting for live GPS fix"
									})
								] }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
									className: "w3d-muted text-slate-500 dark:text-slate-400",
									children: "Select a participant above to view role and live location details."
								})
							})]
						})]
					})
				]
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)("footer", {
				className: "w3d-topbar w3d-topbar-footer relative z-20 shrink-0 px-3 pt-2.5 pb-[calc(env(safe-area-inset-bottom,0px)+12px)] bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border-t border-slate-200/80 dark:border-white/10 space-y-2.5",
				children: /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
					className: "max-w-4xl mx-auto space-y-2.5",
					children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						className: "grid grid-cols-4 gap-2",
						role: "group",
						"aria-label": "Convoy quick alerts",
						children: ALERT_OPTIONS.map(({ kind, label, icon: Icon }) => {
							return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
								type: "button",
								onClick: () => handleAlertAction(kind),
								className: `min-h-[44px] px-2 py-2 rounded-2xl text-xs font-semibold transition-all flex items-center justify-center gap-1.5 whitespace-nowrap ${kind === "sos" ? "w3d-btn-danger bg-rose-600 hover:bg-rose-700 text-white shadow-sm" : "w3d-btn-secondary bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-200/80 dark:border-slate-700"}`,
								"data-testid": `group-ride-alert-${kind}-btn`,
								children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Icon, { className: "w-4 h-4 shrink-0" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: label })]
							}, kind);
						})
					}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "flex items-center gap-2.5",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
							type: "button",
							onClick: () => setParticipantsOpen((open) => !open),
							"aria-expanded": participantsOpen,
							className: "w3d-btn-secondary flex-1 min-h-[44px] px-4 py-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-xs sm:text-sm font-semibold text-slate-900 dark:text-white flex items-center justify-between gap-2 whitespace-nowrap",
							"data-testid": "group-ride-participants-toggle-btn",
							children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", {
								className: "inline-flex items-center gap-2",
								children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(UsersRound, { className: "w-4 h-4 shrink-0" }), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
									"Riders (",
									capacity.label,
									")"
								] })]
							}), participantsOpen ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ChevronDown, { className: "w-4 h-4 shrink-0" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ChevronUp, { className: "w-4 h-4 shrink-0" })]
						}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
							type: "button",
							onClick: () => setEndConfirmOpen(true),
							className: "w3d-btn-danger-soft min-h-[44px] px-4 py-2 rounded-2xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/50 hover:bg-rose-100 dark:hover:bg-rose-950/70 text-xs sm:text-sm font-semibold text-rose-700 dark:text-rose-200 whitespace-nowrap shrink-0",
							"data-testid": "group-ride-end-btn",
							children: isLeader ? "End Ride" : "Leave Ride"
						})]
					})]
				})
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)(ConfirmDialog, {
				open: sosConfirmOpen,
				title: "SOS Alert",
				description: "Emergency SOS alert broadcasting to group riders activates once live GPS convoy sync connects in Phase 5. No alert has been sent.",
				confirmLabel: "Understood",
				cancelLabel: "Close",
				onConfirm: () => {
					setSosConfirmOpen(false);
					setStatusFeedback(ALERT_OPTIONS[3].notice);
				},
				onCancel: () => setSosConfirmOpen(false)
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)(ConfirmDialog, {
				open: endConfirmOpen,
				title: isLeader ? "End this Group Ride?" : "Leave this Group Ride?",
				description: isLeader ? "This ends the Group Ride for all participants." : "You will leave this active Group Ride and return to the Group Ride dashboard.",
				confirmLabel: isLeader ? "End Ride" : "Leave Ride",
				destructive: true,
				onConfirm: () => {
					setEndConfirmOpen(false);
					const action = isLeader ? onEndRide : onLeaveRide ?? onEndRide;
					Promise.resolve(action()).catch((err) => {
						setStatusFeedback(err instanceof Error ? err.message : "Unable to update ride state right now.");
					});
				},
				onCancel: () => setEndConfirmOpen(false)
			})
		]
	});
};
export { GroupRideMapScreen };
