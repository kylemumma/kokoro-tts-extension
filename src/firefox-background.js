// Firefox MV3 entry point. Firefox has no offscreen API, but its background
// event page is a real DOM page — so the router and the TTS engine share it.
// (Chrome instead runs background.js alone as a service worker and loads
// engine.js in offscreen.html.)
import "./background.js";
import "./engine.js";
