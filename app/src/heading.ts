import maplibregl, { type Map as MlMap } from "maplibre-gl";

// Compass heading (degrees clockwise from north) shared by every map.
// Uses only the phone's compass sensor, so it works fully offline.
let heading: number | null = null;
let listening = false;
const listeners = new Set<() => void>();

type IOSOrientationEvent = DeviceOrientationEvent & { webkitCompassHeading?: number };
type PermissionApi = { requestPermission?: () => Promise<"granted" | "denied"> };

function screenAngle(): number {
  return screen.orientation?.angle ?? (window as unknown as { orientation?: number }).orientation ?? 0;
}

function onOrientation(e: Event) {
  const ev = e as IOSOrientationEvent;
  let h: number | null = null;
  if (typeof ev.webkitCompassHeading === "number" && ev.webkitCompassHeading >= 0) {
    h = ev.webkitCompassHeading; // iPhone: already relative to north
  } else if ((ev.absolute || e.type === "deviceorientationabsolute") && ev.alpha != null) {
    h = 360 - ev.alpha; // Android: alpha is counter-clockwise
  }
  if (h == null) return;
  heading = (h + screenAngle() + 360) % 360;
  listeners.forEach((l) => l());
}

function listen() {
  if (listening) return;
  listening = true;
  // iPhone sends compass readings on "deviceorientation"; Android on "deviceorientationabsolute".
  window.addEventListener("deviceorientation", onOrientation);
  window.addEventListener("deviceorientationabsolute", onOrientation);
}

/** Must be called from a tap: iPhone only asks for compass access in response to one. */
function enableCompass() {
  if (listening || typeof DeviceOrientationEvent === "undefined") return;
  const api = DeviceOrientationEvent as unknown as PermissionApi;
  if (typeof api.requestPermission === "function") {
    api.requestPermission().then((r) => { if (r === "granted") listen(); }, () => { /* not allowed */ });
  } else {
    listen();
  }
}

/** Adds the "my location" button, with a cone on the blue dot showing which way the phone faces. */
export function addLocateControl(m: MlMap) {
  const ctl = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true });
  m.addControl(ctl, "top-right");

  const cone = document.createElement("div");
  cone.className = "heading-cone";
  let shown = 0; // unwrapped angle so the cone never spins the long way round 359° → 0°
  let frame = 0;

  const draw = () => {
    frame = 0;
    const dot = m.getContainer().querySelector(".maplibregl-user-location-dot");
    if (!dot) return;
    if (cone.parentElement !== dot) dot.appendChild(cone);
    if (heading == null) { cone.style.display = "none"; return; }
    const target = heading - m.getBearing();
    shown += ((((target - shown) % 360) + 540) % 360) - 180;
    cone.style.display = "";
    cone.style.transform = `rotate(${shown}deg)`;
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(draw); };

  listeners.add(schedule);
  m.on("rotate", schedule);
  ctl.on("geolocate", schedule);
  m.getContainer().addEventListener("click", (e) => {
    if ((e.target as Element).closest?.(".maplibregl-ctrl-geolocate")) enableCompass();
  });
  m.on("remove", () => { listeners.delete(schedule); if (frame) cancelAnimationFrame(frame); });
  return ctl;
}
