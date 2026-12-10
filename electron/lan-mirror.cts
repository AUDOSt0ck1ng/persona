// SPIKE: throwaway LAN video mirror of the avatar canvas over WebRTC.
// The viewer page and its one signaling route are the only things served on
// the LAN; the control API in bridge-server stays loopback-only.
import http from 'node:http';
import os from 'node:os';

export const LAN_MIRROR_AT_LAUNCH = process.env.PERSONA_LAN_MIRROR === '1';
const DEFAULT_PORT = 47832;
const ANSWER_TIMEOUT_MS = 10_000;
const MAX_OFFER_BYTES = 64 * 1024;

export interface LanMirrorDeps {
  // Hands the viewer's offer to the avatar renderer; resolves with its answer.
  requestAnswer(offerSdp: string): Promise<string>;
  // The server never came up, e.g. the port is taken by another program.
  onStartFailed(error: Error, port: number): void;
}

export interface LanMirror {
  close(): void;
}

let nextOfferId = 1;
const pendingAnswers = new Map<
  number,
  { resolve: (sdp: string) => void; reject: (error: Error) => void }
>();

export function createOfferRequest(
  send: (id: number, sdp: string) => void,
  offerSdp: string,
): Promise<string> {
  const id = nextOfferId++;
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingAnswers.delete(id);
      reject(new Error('avatar renderer did not answer'));
    }, ANSWER_TIMEOUT_MS);
    pendingAnswers.set(id, {
      resolve: (sdp) => { clearTimeout(timer); resolve(sdp); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    send(id, offerSdp);
  });
}

export function settleOfferRequest(
  id: unknown,
  answerSdp: unknown,
  error: unknown,
): void {
  if (typeof id !== 'number') return;
  const pending = pendingAnswers.get(id);
  if (!pending) return;
  pendingAnswers.delete(id);
  if (typeof answerSdp === 'string') pending.resolve(answerSdp);
  else pending.reject(new Error(typeof error === 'string' ? error : 'no answer'));
}

function lanAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((info): info is os.NetworkInterfaceInfo =>
      info != null && info.family === 'IPv4' && !info.internal)
    .map((info) => info.address);
}

export function startLanMirror(deps: LanMirrorDeps): LanMirror {
  const port = Number(process.env.PERSONA_MIRROR_PORT) || DEFAULT_PORT;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://mirror');
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(VIEWER_HTML);
      return;
    }
    if (request.method === 'POST' && url.pathname === '/offer') {
      let body = '';
      let tooLarge = false;
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > MAX_OFFER_BYTES) {
          tooLarge = true;
          request.destroy();
        }
      });
      request.on('end', () => {
        if (tooLarge) return;
        deps.requestAnswer(body).then(
          (answer) => {
            response.writeHead(200, { 'content-type': 'application/sdp' });
            response.end(answer);
          },
          (error: unknown) => {
            response.writeHead(503, { 'content-type': 'text/plain' });
            response.end(error instanceof Error ? error.message : 'failed');
          },
        );
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  let listening = false;
  server.listen(port, '0.0.0.0', () => {
    listening = true;
    for (const address of lanAddresses()) {
      console.log(`[lan-mirror] viewer: http://${address}:${port}/`);
    }
  });
  server.on('error', (error) => {
    console.error('[lan-mirror]', error);
    if (!listening) deps.onStartFailed(error, port);
  });
  return {
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const VIEWER_HTML = `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<title>Persona Mirror</title>
<style>
  html, body { margin: 0; height: 100%; background: #000; overflow: hidden;
    touch-action: none; user-select: none; -webkit-user-select: none; }
  video { width: 100%; height: 100%; object-fit: contain; background: #000; }
  #stats { position: fixed; left: 8px; top: 8px; padding: 6px 8px;
    font: 12px/1.4 ui-monospace, monospace; color: #9f9; background: #0008;
    border-radius: 4px; white-space: pre; cursor: pointer; z-index: 1; }
  #start { position: fixed; inset: 0; margin: auto; width: 12em; height: 3em;
    font-size: 18px; display: none; }
</style>
</head>
<body>
<video id="v" autoplay playsinline muted></video>
<div id="stats">connecting…</div>
<button id="start">點此開始播放</button>
<script>
const video = document.getElementById('v');
const statsEl = document.getElementById('stats');
const startBtn = document.getElementById('start');
let pc = null;
let statsCollapsed = false;
let statsText = 'connecting…';
function showStats(text) {
  statsText = text;
  statsEl.textContent = statsCollapsed ? '▸ info' : text;
}
// Tapping the panel toggles it; it must not reach the pan/zoom gestures.
statsEl.addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  statsCollapsed = !statsCollapsed;
  showStats(statsText);
});
let channel = null;
let retryTimer = null;
const view = { zoom: 1, panX: 0, panY: 0 };
let sendQueued = false;

// The PC renders at the phone's own shape and pixel density, capped at 1920.
function viewSize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  let w = window.innerWidth * dpr, h = window.innerHeight * dpr;
  const scale = Math.min(1, 1920 / Math.max(w, h));
  return { width: Math.round(w * scale), height: Math.round(h * scale) };
}

function sendView() {
  if (sendQueued) return;
  sendQueued = true;
  requestAnimationFrame(() => {
    sendQueued = false;
    if (channel && channel.readyState === 'open') {
      channel.send(JSON.stringify(Object.assign({}, view, viewSize())));
    }
  });
}
window.addEventListener('resize', sendView);

function waitIce(conn) {
  if (conn.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { if (conn.iceGatheringState === 'complete') resolve(); };
    conn.addEventListener('icegatheringstatechange', done);
    setTimeout(resolve, 2000);
  });
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; connect(); }, 2000);
}

async function connect() {
  if (pc) pc.close();
  const conn = new RTCPeerConnection();
  pc = conn;
  conn.addTransceiver('video', { direction: 'recvonly' });
  channel = conn.createDataChannel('view');
  channel.onopen = sendView;
  conn.ontrack = (event) => {
    // Ask the jitter buffer to hold as little as the browser allows.
    if ('playoutDelayHint' in event.receiver) event.receiver.playoutDelayHint = 0;
    if ('jitterBufferTarget' in event.receiver) event.receiver.jitterBufferTarget = 0;
    video.srcObject = event.streams[0] || new MediaStream([event.track]);
    video.play().catch(() => { startBtn.style.display = 'block'; });
  };
  conn.onconnectionstatechange = () => {
    if (conn !== pc) return;
    if (['failed', 'disconnected', 'closed'].includes(conn.connectionState)) {
      showStats('reconnecting… (' + conn.connectionState + ')');
      scheduleRetry();
    }
  };
  try {
    await conn.setLocalDescription(await conn.createOffer());
    await waitIce(conn);
    const res = await fetch('/offer', { method: 'POST', body: conn.localDescription.sdp });
    if (!res.ok) throw new Error(await res.text());
    await conn.setRemoteDescription({ type: 'answer', sdp: await res.text() });
  } catch (error) {
    showStats('error: ' + error.message + '\\nretrying…');
    scheduleRetry();
  }
}

startBtn.onclick = () => { startBtn.style.display = 'none'; video.play(); };

// One finger pans, two fingers pinch-zoom, a double tap resets.
const touches = new Map();
let pinchStart = null;
let lastTap = 0;
function distance() {
  const [a, b] = [...touches.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
}
document.addEventListener('pointerdown', (e) => {
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (touches.size === 2) pinchStart = { dist: distance(), zoom: view.zoom };
  if (touches.size === 1) {
    const now = Date.now();
    if (now - lastTap < 300) {
      view.zoom = 1; view.panX = 0; view.panY = 0; sendView();
    }
    lastTap = now;
  }
});
document.addEventListener('pointermove', (e) => {
  const prev = touches.get(e.pointerId);
  if (!prev) return;
  const next = { x: e.clientX, y: e.clientY };
  touches.set(e.pointerId, next);
  if (touches.size === 1) {
    view.panX += (next.x - prev.x) / window.innerWidth;
    view.panY += (next.y - prev.y) / window.innerHeight;
  } else if (touches.size === 2 && pinchStart) {
    view.zoom = Math.min(8, Math.max(0.3, pinchStart.zoom * distance() / pinchStart.dist));
  }
  sendView();
});
function release(e) {
  touches.delete(e.pointerId);
  if (touches.size < 2) pinchStart = null;
}
document.addEventListener('pointerup', release);
document.addEventListener('pointercancel', release);
// Desktop browsers: wheel zooms, for testing without a phone.
document.addEventListener('wheel', (e) => {
  e.preventDefault();
  view.zoom = Math.min(8, Math.max(0.3, view.zoom * Math.exp(-e.deltaY / 500)));
  sendView();
}, { passive: false });

let last = null;
setInterval(async () => {
  if (!pc || pc.connectionState !== 'connected') return;
  const report = await pc.getStats();
  let inbound = null, pair = null;
  report.forEach((s) => {
    if (s.type === 'inbound-rtp' && s.kind === 'video') inbound = s;
    if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
  });
  if (!inbound) return;
  const lines = [];
  if (last) {
    const frames = inbound.framesDecoded - last.framesDecoded;
    const dt = (inbound.timestamp - last.timestamp) / 1000;
    lines.push('fps        ' + (frames / dt).toFixed(0));
    const emitted = inbound.jitterBufferEmittedCount - last.jitterBufferEmittedCount;
    if (emitted > 0) {
      lines.push('jitter buf ' + ((inbound.jitterBufferDelay - last.jitterBufferDelay) / emitted * 1000).toFixed(0) + ' ms');
    }
    if (frames > 0 && inbound.totalDecodeTime != null) {
      lines.push('decode     ' + ((inbound.totalDecodeTime - last.totalDecodeTime) / frames * 1000).toFixed(1) + ' ms');
    }
    const bytes = inbound.bytesReceived - last.bytesReceived;
    lines.push('bitrate    ' + (bytes * 8 / dt / 1e6).toFixed(2) + ' Mbps');
  }
  if (pair && pair.currentRoundTripTime != null) {
    lines.push('rtt        ' + (pair.currentRoundTripTime * 1000).toFixed(0) + ' ms');
  }
  lines.push('size       ' + (inbound.frameWidth || '?') + 'x' + (inbound.frameHeight || '?'));
  if (inbound.decoderImplementation) lines.push('decoder    ' + inbound.decoderImplementation);
  showStats(lines.join('\\n'));
  last = inbound;
}, 1000);

connect();
</script>
</body>
</html>
`;
