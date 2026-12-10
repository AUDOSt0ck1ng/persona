// SPIKE: answers LAN viewer offers with a live render of the avatar scene
// from a phone-owned camera, so the PC window size never limits the phone.
import * as THREE from 'three';

const CAPTURE_FPS = 60;
const MAX_BITRATE = 8_000_000;
const ICE_GATHER_TIMEOUT_MS = 2000;
// Must exceed ANSWER_TIMEOUT_MS in electron/lan-mirror.cts: an answer sent
// near that limit still needs time for the viewer to finish connecting.
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_EDGE = 1920;

interface MirrorView {
  zoom: number;
  panX: number;
  panY: number;
  width: number;
  height: number;
}

const view: MirrorView = { zoom: 1, panX: 0, panY: 0, width: 720, height: 1280 };
let sizeDirty = true;
let mirrorCanvas: HTMLCanvasElement | null = null;
let mirrorRenderer: THREE.WebGLRenderer | null = null;
const mirrorCamera = new THREE.PerspectiveCamera();
let stream: MediaStream | null = null;
const peers = new Set<RTCPeerConnection>();

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function applyView(message: unknown): void {
  if (typeof message !== 'object' || message === null) return;
  const next = message as Partial<MirrorView>;
  view.zoom = clamp(next.zoom, 0.3, 8, view.zoom);
  view.panX = clamp(next.panX, -2, 2, view.panX);
  view.panY = clamp(next.panY, -2, 2, view.panY);
  const width = Math.round(clamp(next.width, 160, MAX_EDGE, view.width));
  const height = Math.round(clamp(next.height, 160, MAX_EDGE, view.height));
  if (width !== view.width || height !== view.height) {
    view.width = width;
    view.height = height;
    sizeDirty = true;
  }
}

function canvasStream(): MediaStream {
  const track = stream?.getVideoTracks()[0];
  if (stream && track && track.readyState === 'live') return stream;
  mirrorCanvas ??= document.createElement('canvas');
  mirrorCanvas.width = view.width;
  mirrorCanvas.height = view.height;
  stream = mirrorCanvas.captureStream(CAPTURE_FPS);
  const video = stream.getVideoTracks()[0];
  if (video) video.contentHint = 'motion';
  return stream;
}

// Textures rendered by the main WebGL context (ContactShadows) cannot be read
// by the mirror's own context, so those meshes are left out of its frame.
function usesForeignRenderTarget(object: THREE.Object3D): boolean {
  const material = (object as THREE.Mesh).material;
  if (!material) return false;
  const materials = Array.isArray(material) ? material : [material];
  return materials.some((entry) =>
    (entry as THREE.MeshBasicMaterial).map?.isRenderTargetTexture === true);
}

export function renderLanMirror(
  scene: THREE.Scene,
  camera: THREE.Camera,
  gl: THREE.WebGLRenderer,
): void {
  if (peers.size === 0 || !mirrorCanvas) return;
  if (!(camera instanceof THREE.PerspectiveCamera)) return;
  mirrorRenderer ??= new THREE.WebGLRenderer({
    canvas: mirrorCanvas,
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
  });
  const renderer = mirrorRenderer;
  renderer.toneMapping = gl.toneMapping;
  renderer.toneMappingExposure = gl.toneMappingExposure;
  renderer.outputColorSpace = gl.outputColorSpace;
  if (sizeDirty) {
    renderer.setPixelRatio(1);
    renderer.setSize(view.width, view.height, false);
    sizeDirty = false;
  }

  // Follows the PC camera, so the phone keeps the same full-body framing; the
  // phone's zoom narrows the vertical field and its pan shifts the image.
  mirrorCamera.position.copy(camera.position);
  mirrorCamera.quaternion.copy(camera.quaternion);
  mirrorCamera.near = camera.near;
  mirrorCamera.far = camera.far;
  const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
  mirrorCamera.fov = THREE.MathUtils.radToDeg(
    2 * Math.atan(Math.tan(halfFov) / view.zoom),
  );
  mirrorCamera.aspect = view.width / view.height;
  mirrorCamera.setViewOffset(
    view.width,
    view.height,
    -view.panX * view.width,
    -view.panY * view.height,
    view.width,
    view.height,
  );
  mirrorCamera.updateProjectionMatrix();

  const hidden: THREE.Object3D[] = [];
  scene.traverse((object) => {
    if (object.visible && usesForeignRenderTarget(object)) hidden.push(object);
  });
  for (const object of hidden) object.visible = false;
  renderer.render(scene, mirrorCamera);
  for (const object of hidden) object.visible = true;
}

function waitIceGathering(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') resolve();
    });
    setTimeout(resolve, ICE_GATHER_TIMEOUT_MS);
  });
}

// Hardware H.264 is the most likely codec to decode cheaply on any phone.
function preferH264(transceiver: RTCRtpTransceiver): void {
  const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs;
  if (!codecs || !transceiver.setCodecPreferences) return;
  const h264 = codecs.filter((codec) => codec.mimeType === 'video/H264');
  if (h264.length === 0) return;
  transceiver.setCodecPreferences([
    ...h264,
    ...codecs.filter((codec) => codec.mimeType !== 'video/H264'),
  ]);
}

async function answer(offerSdp: string): Promise<string> {
  const source = canvasStream();
  const track = source.getVideoTracks()[0];
  if (!track) throw new Error('mirror canvas has no video track');

  const pc = new RTCPeerConnection();
  peers.add(pc);
  // Any peer left in `peers` keeps the mirror rendering every frame, so every
  // way a negotiation can end without a connection has to come through here.
  const dropPeer = (): void => {
    peers.delete(pc);
    pc.close();
  };
  pc.addEventListener('datachannel', (event) => {
    event.channel.addEventListener('message', (message: MessageEvent) => {
      try {
        applyView(JSON.parse(String(message.data)));
      } catch {
        // A malformed gesture update is dropped; the next one replaces it.
      }
    });
  });
  pc.addEventListener('connectionstatechange', () => {
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) {
      dropPeer();
    }
  });
  setTimeout(() => {
    if (pc.connectionState !== 'connected') dropPeer();
  }, CONNECT_TIMEOUT_MS);

  try {
    return await negotiate(pc, offerSdp, source, track);
  } catch (error) {
    dropPeer();
    throw error;
  }
}

async function negotiate(
  pc: RTCPeerConnection,
  offerSdp: string,
  source: MediaStream,
  track: MediaStreamTrack,
): Promise<string> {
  await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
  const transceiver = pc.getTransceivers()
    .find((candidate) => candidate.receiver.track.kind === 'video');
  if (!transceiver) throw new Error('offer has no video section');
  transceiver.direction = 'sendonly';
  await transceiver.sender.replaceTrack(track);
  transceiver.sender.setStreams?.(source);
  preferH264(transceiver);

  await pc.setLocalDescription(await pc.createAnswer());
  // Encodings exist only once negotiation has started. A LAN link has the
  // bandwidth, so hold resolution instead of starting small and ramping up.
  const parameters = transceiver.sender.getParameters();
  parameters.degradationPreference = 'maintain-resolution';
  for (const encoding of parameters.encodings ?? []) {
    encoding.maxBitrate = MAX_BITRATE;
  }
  await transceiver.sender.setParameters(parameters).catch(() => {});
  await waitIceGathering(pc);
  const local = pc.localDescription;
  if (!local) throw new Error('no local description');
  return local.sdp;
}

function closeAllPeers(): void {
  for (const pc of peers) pc.close();
  peers.clear();
}

// Turning the mirror off hands its WebGL context back to the GPU; the next
// viewer rebuilds it. Only the mirror's renderer is disposed: textures and
// materials belong to the shared scene and the PC window still needs them.
function stopMirror(): void {
  closeAllPeers();
  for (const track of stream?.getTracks() ?? []) track.stop();
  stream = null;
  if (mirrorRenderer) {
    mirrorRenderer.dispose();
    mirrorRenderer.forceContextLoss();
    mirrorRenderer = null;
  }
  mirrorCanvas = null;
  sizeDirty = true;
}

export function startLanMirrorResponder(): (() => void) | undefined {
  const bridge = window.personaBridge;
  if (!bridge?.onMirrorOffer || !bridge.sendMirrorAnswer) return undefined;
  const send = bridge.sendMirrorAnswer;
  const unsubscribe = bridge.onMirrorOffer((id, sdp) => {
    answer(sdp).then(
      (answerSdp) => send(id, answerSdp),
      (error: unknown) => send(
        id,
        null,
        error instanceof Error ? error.message : String(error),
      ),
    );
  });
  const unsubscribeStop = bridge.onMirrorStop?.(stopMirror);
  return () => {
    unsubscribe();
    unsubscribeStop?.();
    closeAllPeers();
  };
}
