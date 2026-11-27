import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActiveRoomSummary,
  PeerStatus,
  RESOLUTION_DIMENSIONS,
  StreamMode,
  StreamQualityConfig,
  StreamTelemetry,
  TransportMode,
  formatQualityLabel,
} from '../types/stream';

const ICE_SERVERS: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
  iceCandidatePoolSize: 4,
  bundlePolicy: 'max-bundle',
  rtcpMuxPolicy: 'require',
};

const P2P_FALLBACK_TIMEOUT_MS = 4000;
const MAX_WS_BUFFER_BYTES = 512 * 1024;

interface PeerEntry {
  pc: RTCPeerConnection;
  pendingCandidates: RTCIceCandidateInit[];
  lastBytes: number;
  lastTimestamp: number;
}

interface ImageCaptureLike {
  grabFrame: () => Promise<ImageBitmap>;
}

let cachedRelayMime: 'image/webp' | 'image/jpeg' | null = null;
function getRelayMimeType(): 'image/webp' | 'image/jpeg' {
  if (cachedRelayMime) return cachedRelayMime;
  try {
    const testCanvas = document.createElement('canvas');
    testCanvas.width = 2;
    testCanvas.height = 2;
    const isWebp = testCanvas.toDataURL('image/webp').startsWith('data:image/webp');
    cachedRelayMime = isWebp ? 'image/webp' : 'image/jpeg';
  } catch {
    cachedRelayMime = 'image/jpeg';
  }
  return cachedRelayMime;
}

function detectImageMime(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
  // RIFF header = WebP
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return 'image/webp';
  }
  return 'image/jpeg';
}

function getRelayCompressionQuality(maxBitrateMbps: number): number {
  const normalized = Math.min(1, Math.max(0, (maxBitrateMbps - 1) / 14));
  return Number((0.45 + normalized * 0.43).toFixed(2));
}

function createWorkerTimer(intervalMs: number, onTick: () => void): () => void {
  try {
    const code = `
      let timerId = null;
      self.onmessage = (e) => {
        if (timerId !== null) clearInterval(timerId);
        const ms = Number(e.data);
        if (ms > 0) {
          timerId = setInterval(() => self.postMessage(1), ms);
        }
      };
    `;
    const blob = new Blob([code], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    worker.onmessage = () => onTick();
    worker.postMessage(intervalMs);
    return () => {
      worker.postMessage(0);
      worker.terminate();
      URL.revokeObjectURL(url);
    };
  } catch {
    const id = window.setInterval(onTick, intervalMs);
    return () => window.clearInterval(id);
  }
}

export function useScreenStream(qualityConfig: StreamQualityConfig) {
  const [wsConnected, setWsConnected] = useState(false);
  const [mode, setMode] = useState<StreamMode>('idle');
  const [transportMode, setTransportMode] = useState<TransportMode>('p2p');
  const [relayNeededByViewer, setRelayNeededByViewer] = useState(false);
  const [hasRelayFrame, setHasRelayFrame] = useState(false);
  const [roomId, setRoomId] = useState<string | null>(null);
  const [remoteQualityLabel, setRemoteQualityLabel] = useState<string | null>(null);
  const [viewerCount, setViewerCount] = useState(0);
  const [peerStatus, setPeerStatus] = useState<PeerStatus>('disconnected');
  const [activeRooms, setActiveRooms] = useState<ActiveRoomSummary[]>([]);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [telemetry, setTelemetry] = useState<StreamTelemetry | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const p2pFallbackTimerRef = useRef<number | null>(null);
  const modeRef = useRef<StreamMode>('idle');
  const transportModeRef = useRef<TransportMode>('p2p');
  const peerStatusRef = useRef<PeerStatus>('disconnected');
  const hasP2PVideoFramesRef = useRef(false);
  const roomIdRef = useRef<string | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const qualityRef = useRef<StreamQualityConfig>(qualityConfig);

  // Canvas ref + pending frame buffer for instant first-frame relay playback
  const relayCanvasElRef = useRef<HTMLCanvasElement | null>(null);
  const pendingImageDataRef = useRef<ArrayBuffer | null>(null);
  const decodingRelayRef = useRef(false);
  const lastDecodedFrameRef = useRef<ImageBitmap | null>(null);
  const relayStatsRef = useRef({ frames: 0, bytes: 0, width: 0, height: 0, lastReset: Date.now() });

  const broadcasterPeersRef = useRef<Map<string, PeerEntry>>(new Map());
  const viewerPeerRef = useRef<PeerEntry | null>(null);
  const viewerIdRef = useRef<string | null>(null);

  useEffect(() => {
    qualityRef.current = qualityConfig;
  }, [qualityConfig]);

  const setRelayCanvasRef = useCallback((el: HTMLCanvasElement | null) => {
    relayCanvasElRef.current = el;
    if (el && lastDecodedFrameRef.current) {
      const bmp = lastDecodedFrameRef.current;
      if (el.width !== bmp.width || el.height !== bmp.height) {
        el.width = bmp.width;
        el.height = bmp.height;
      }
      const ctx = el.getContext('2d');
      if (ctx) {
        ctx.drawImage(bmp, 0, 0);
      }
    }
  }, []);

  const sendSignal = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }, []);

  const clearFallbackTimer = useCallback(() => {
    if (p2pFallbackTimerRef.current) {
      clearTimeout(p2pFallbackTimerRef.current);
      p2pFallbackTimerRef.current = null;
    }
  }, []);

  const markP2PVideoPlaying = useCallback(() => {
    hasP2PVideoFramesRef.current = true;
    clearFallbackTimer();
    peerStatusRef.current = 'connected';
    setPeerStatus('connected');
    setErrorMessage(null);
  }, [clearFallbackTimer]);

  const applySenderParameters = useCallback(async (pc: RTCPeerConnection, cfg: StreamQualityConfig) => {
    const senders = pc.getSenders();
    for (const sender of senders) {
      if (sender.track?.kind !== 'video') continue;
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = Math.round(cfg.maxBitrateMbps * 1_000_000);
        params.encodings[0].maxFramerate = cfg.frameRate;
        (params.encodings[0] as RTCRtpEncodingParameters & { networkPriority?: string }).networkPriority = 'high';
        params.degradationPreference = cfg.priority;
        await sender.setParameters(params);
      } catch {
        // Ignore unsupported browser encoding parameters
      }
    }
  }, []);

  const closeAllPeers = useCallback(() => {
    for (const [, entry] of broadcasterPeersRef.current) {
      entry.pc.onicecandidate = null;
      entry.pc.onconnectionstatechange = null;
      entry.pc.oniceconnectionstatechange = null;
      entry.pc.close();
    }
    broadcasterPeersRef.current.clear();

    if (viewerPeerRef.current) {
      viewerPeerRef.current.pc.onicecandidate = null;
      viewerPeerRef.current.pc.ontrack = null;
      viewerPeerRef.current.pc.onconnectionstatechange = null;
      viewerPeerRef.current.pc.oniceconnectionstatechange = null;
      viewerPeerRef.current.pc.close();
      viewerPeerRef.current = null;
    }
    viewerIdRef.current = null;
  }, []);

  const activateRelayFallback = useCallback(() => {
    clearFallbackTimer();
    if (modeRef.current !== 'watching' || !roomIdRef.current) return;
    if (transportModeRef.current === 'relay') return;

    if (viewerPeerRef.current) {
      viewerPeerRef.current.pc.onicecandidate = null;
      viewerPeerRef.current.pc.ontrack = null;
      viewerPeerRef.current.pc.onconnectionstatechange = null;
      viewerPeerRef.current.pc.oniceconnectionstatechange = null;
      viewerPeerRef.current.pc.close();
      viewerPeerRef.current = null;
    }

    setRemoteStream(null);
    transportModeRef.current = 'relay';
    setTransportMode('relay');
    setErrorMessage(null);
    peerStatusRef.current = 'connecting';
    setPeerStatus('connecting');
    sendSignal({ type: 'request-relay', roomId: roomIdRef.current });
  }, [clearFallbackTimer, sendSignal]);

  const stopAll = useCallback(
    (notifyServer = true) => {
      clearFallbackTimer();
      if (notifyServer && roomIdRef.current) {
        sendSignal({ type: 'leave-room', roomId: roomIdRef.current });
      }
      closeAllPeers();

      if (localStreamRef.current) {
        for (const track of localStreamRef.current.getTracks()) {
          track.onended = null;
          track.stop();
        }
        localStreamRef.current = null;
      }

      if (lastDecodedFrameRef.current) {
        lastDecodedFrameRef.current.close();
        lastDecodedFrameRef.current = null;
      }

      pendingImageDataRef.current = null;
      decodingRelayRef.current = false;
      hasP2PVideoFramesRef.current = false;
      modeRef.current = 'idle';
      transportModeRef.current = 'p2p';
      peerStatusRef.current = 'disconnected';
      roomIdRef.current = null;

      setRelayNeededByViewer(false);
      setHasRelayFrame(false);
      setTransportMode('p2p');
      setLocalStream(null);
      setRemoteStream(null);
      setRoomId(null);
      setRemoteQualityLabel(null);
      setViewerCount(0);
      setPeerStatus('disconnected');
      setTelemetry(null);
      setMode('idle');
    },
    [clearFallbackTimer, closeAllPeers, sendSignal]
  );

  const drawRelayBuffer = useCallback(async () => {
    if (decodingRelayRef.current) return;
    const buffer = pendingImageDataRef.current;
    if (!buffer) return;

    pendingImageDataRef.current = null;
    decodingRelayRef.current = true;

    try {
      const mime = detectImageMime(buffer);
      const blob = new Blob([buffer], { type: mime });

      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        if (lastDecodedFrameRef.current) {
          lastDecodedFrameRef.current.close();
        }
        lastDecodedFrameRef.current = bitmap;

        const canvas = relayCanvasElRef.current;
        if (canvas) {
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(bitmap, 0, 0);
          }
        }
        relayStatsRef.current.frames += 1;
        relayStatsRef.current.bytes += buffer.byteLength;
        relayStatsRef.current.width = bitmap.width;
        relayStatsRef.current.height = bitmap.height;
      } else {
        const url = URL.createObjectURL(blob);
        await new Promise<void>((resolve) => {
          const img = new Image();
          img.onload = () => {
            const canvas = relayCanvasElRef.current;
            if (canvas) {
              if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
                canvas.width = img.naturalWidth;
                canvas.height = img.naturalHeight;
              }
              const ctx = canvas.getContext('2d');
              if (ctx) {
                ctx.drawImage(img, 0, 0);
              }
            }
            relayStatsRef.current.frames += 1;
            relayStatsRef.current.bytes += buffer.byteLength;
            relayStatsRef.current.width = img.naturalWidth;
            relayStatsRef.current.height = img.naturalHeight;
            URL.revokeObjectURL(url);
            resolve();
          };
          img.onerror = () => {
            URL.revokeObjectURL(url);
            resolve();
          };
          img.src = url;
        });
      }

      setHasRelayFrame(true);
      if (peerStatusRef.current !== 'connected') {
        peerStatusRef.current = 'connected';
        setPeerStatus('connected');
      }
    } catch {
      // Ignore malformed frame
    } finally {
      decodingRelayRef.current = false;
      if (pendingImageDataRef.current) {
        void drawRelayBuffer();
      }
    }
  }, []);

  const createBroadcasterOfferForViewer = useCallback(
    async (targetViewerId: string, activeRoomId: string) => {
      const stream = localStreamRef.current;
      if (!stream) return;

      const existing = broadcasterPeersRef.current.get(targetViewerId);
      if (existing) {
        existing.pc.close();
        broadcasterPeersRef.current.delete(targetViewerId);
      }

      const pc = new RTCPeerConnection(ICE_SERVERS);
      const entry: PeerEntry = {
        pc,
        pendingCandidates: [],
        lastBytes: 0,
        lastTimestamp: 0,
      };
      broadcasterPeersRef.current.set(targetViewerId, entry);

      for (const track of stream.getTracks()) {
        pc.addTrack(track, stream);
      }

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          sendSignal({
            type: 'ice-candidate',
            roomId: activeRoomId,
            viewerId: targetViewerId,
            candidate: event.candidate.toJSON(),
          });
        }
      };

      const updateBroadcasterStatus = () => {
        const states = Array.from(broadcasterPeersRef.current.values()).map((p) => p.pc.connectionState);
        if (states.includes('connected')) {
          peerStatusRef.current = 'connected';
          setPeerStatus('connected');
        } else if (states.includes('connecting')) {
          peerStatusRef.current = 'connecting';
          setPeerStatus('connecting');
        } else {
          peerStatusRef.current = 'waiting';
          setPeerStatus('waiting');
        }
      };

      pc.onconnectionstatechange = updateBroadcasterStatus;
      pc.oniceconnectionstatechange = updateBroadcasterStatus;

      await applySenderParameters(pc, qualityRef.current);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      sendSignal({
        type: 'offer',
        roomId: activeRoomId,
        viewerId: targetViewerId,
        sdp: pc.localDescription,
      });
    },
    [applySenderParameters, sendSignal]
  );

  const handleViewerOffer = useCallback(
    async (activeRoomId: string, viewerId: string, sdp: RTCSessionDescriptionInit) => {
      if (transportModeRef.current === 'relay') return;

      if (viewerPeerRef.current) {
        viewerPeerRef.current.pc.close();
      }

      const pc = new RTCPeerConnection(ICE_SERVERS);
      const entry: PeerEntry = {
        pc,
        pendingCandidates: [],
        lastBytes: 0,
        lastTimestamp: 0,
      };
      viewerPeerRef.current = entry;
      peerStatusRef.current = 'connecting';
      setPeerStatus('connecting');

      const inboundStream = new MediaStream();

      pc.ontrack = (event) => {
        const receiver = event.receiver as RTCRtpReceiver & {
          playoutDelayHint?: number;
          jitterBufferTarget?: number;
        };
        try {
          if ('playoutDelayHint' in receiver) {
            receiver.playoutDelayHint = 0;
          }
          if ('jitterBufferTarget' in receiver) {
            receiver.jitterBufferTarget = 0;
          }
        } catch {
          // Ignore unsupported browser hints
        }

        if (event.streams && event.streams[0]) {
          setRemoteStream(event.streams[0]);
        } else {
          inboundStream.addTrack(event.track);
          setRemoteStream(new MediaStream(inboundStream.getTracks()));
        }
      };

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          sendSignal({
            type: 'ice-candidate',
            roomId: activeRoomId,
            viewerId,
            candidate: event.candidate.toJSON(),
          });
        }
      };

      const checkState = () => {
        const connState = pc.connectionState;
        const iceState = pc.iceConnectionState;

        if (connState === 'failed' || iceState === 'failed') {
          activateRelayFallback();
        } else if (connState === 'connecting' || connState === 'new') {
          peerStatusRef.current = 'connecting';
          setPeerStatus('connecting');
        }
      };

      pc.onconnectionstatechange = checkState;
      pc.oniceconnectionstatechange = checkState;

      await pc.setRemoteDescription(new RTCSessionDescription(sdp));

      for (const candidate of entry.pendingCandidates) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
      }
      entry.pendingCandidates = [];

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      sendSignal({
        type: 'answer',
        roomId: activeRoomId,
        viewerId,
        sdp: pc.localDescription,
      });
    },
    [activateRelayFallback, sendSignal]
  );

  // WebSocket signaling + binary relay lifecycle
  useEffect(() => {
    let unmounted = false;

    const connectWs = () => {
      if (unmounted) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws`;
      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        if (unmounted) return;
        setWsConnected(true);
        ws.send(JSON.stringify({ type: 'list-rooms' }));
      };

      ws.onclose = () => {
        if (unmounted) return;
        setWsConnected(false);
        reconnectTimerRef.current = window.setTimeout(connectWs, 2000);
      };

      ws.onerror = () => {
        ws.close();
      };

      ws.onmessage = async (event) => {
        if (event.data instanceof ArrayBuffer) {
          if (modeRef.current === 'watching' && transportModeRef.current === 'relay') {
            pendingImageDataRef.current = event.data;
            void drawRelayBuffer();
          }
          return;
        }

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        const type = String(msg.type || '');

        if (type === 'welcome' || type === 'rooms-list') {
          if (Array.isArray(msg.rooms)) {
            setActiveRooms(msg.rooms as ActiveRoomSummary[]);
          }
          return;
        }

        if (type === 'room-created') {
          const newRoomId = String(msg.roomId || '');
          roomIdRef.current = newRoomId;
          modeRef.current = 'broadcasting';
          transportModeRef.current = 'p2p';
          peerStatusRef.current = 'waiting';

          setRoomId(newRoomId);
          setMode('broadcasting');
          setTransportMode('p2p');
          setPeerStatus('waiting');
          return;
        }

        if (type === 'relay-state') {
          const active = Boolean(msg.active);
          setRelayNeededByViewer(active);
          if (active) {
            peerStatusRef.current = 'connected';
            setPeerStatus('connected');
          }
          return;
        }

        if (type === 'relay-started') {
          transportModeRef.current = 'relay';
          setTransportMode('relay');
          return;
        }

        if (type === 'viewer-joined') {
          const joinedViewerId = String(msg.viewerId || '');
          const count = Number(msg.viewerCount || 0);
          setViewerCount(count);
          if (roomIdRef.current && joinedViewerId) {
            await createBroadcasterOfferForViewer(joinedViewerId, roomIdRef.current);
          }
          return;
        }

        if (type === 'viewer-left') {
          const leftViewerId = String(msg.viewerId || '');
          const count = Number(msg.viewerCount || 0);
          setViewerCount(count);
          const entry = broadcasterPeersRef.current.get(leftViewerId);
          if (entry) {
            entry.pc.close();
            broadcasterPeersRef.current.delete(leftViewerId);
          }
          if (count === 0) {
            peerStatusRef.current = 'waiting';
            setPeerStatus('waiting');
            setRelayNeededByViewer(false);
            setTelemetry(null);
          }
          return;
        }

        if (type === 'joined-room') {
          const joinedRoomId = String(msg.roomId || '');
          const assignedViewerId = String(msg.viewerId || '');
          viewerIdRef.current = assignedViewerId;
          roomIdRef.current = joinedRoomId;
          modeRef.current = 'watching';
          transportModeRef.current = 'p2p';
          peerStatusRef.current = 'connecting';
          hasP2PVideoFramesRef.current = false;

          setRoomId(joinedRoomId);
          setRemoteQualityLabel(typeof msg.qualityLabel === 'string' ? msg.qualityLabel : null);
          setMode('watching');
          setTransportMode('p2p');
          setHasRelayFrame(false);
          setPeerStatus('connecting');
          setErrorMessage(null);

          // Automatically fall back to WebSocket server relay if no decoded P2P video frames play within 4s
          clearFallbackTimer();
          p2pFallbackTimerRef.current = window.setTimeout(() => {
            if (modeRef.current === 'watching' && !hasP2PVideoFramesRef.current) {
              activateRelayFallback();
            }
          }, P2P_FALLBACK_TIMEOUT_MS);
          return;
        }

        if (type === 'quality-updated') {
          if (typeof msg.qualityLabel === 'string') {
            setRemoteQualityLabel(msg.qualityLabel);
          }
          return;
        }

        if (type === 'offer') {
          const activeRoomId = String(msg.roomId || '');
          const vId = String(msg.viewerId || viewerIdRef.current || '');
          const sdp = msg.sdp as RTCSessionDescriptionInit | undefined;
          if (sdp && activeRoomId) {
            await handleViewerOffer(activeRoomId, vId, sdp);
          }
          return;
        }

        if (type === 'answer') {
          const vId = String(msg.viewerId || '');
          const sdp = msg.sdp as RTCSessionDescriptionInit | undefined;
          const entry = broadcasterPeersRef.current.get(vId);
          if (entry && sdp) {
            await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
            for (const candidate of entry.pendingCandidates) {
              await entry.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
            }
            entry.pendingCandidates = [];
          }
          return;
        }

        if (type === 'ice-candidate') {
          const from = String(msg.from || '');
          const candidate = msg.candidate as RTCIceCandidateInit | undefined;
          if (!candidate) return;

          if (from === 'viewer') {
            const vId = String(msg.viewerId || '');
            const entry = broadcasterPeersRef.current.get(vId);
            if (entry) {
              if (entry.pc.remoteDescription) {
                await entry.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
              } else {
                entry.pendingCandidates.push(candidate);
              }
            }
          } else if (from === 'broadcaster') {
            const entry = viewerPeerRef.current;
            if (entry) {
              if (entry.pc.remoteDescription) {
                await entry.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
              } else {
                entry.pendingCandidates.push(candidate);
              }
            }
          }
          return;
        }

        if (type === 'room-closed') {
          stopAll(false);
          setErrorMessage('La diffusion a été arrêtée par l’appareil source.');
          return;
        }

        if (type === 'error') {
          clearFallbackTimer();
          setErrorMessage(typeof msg.message === 'string' ? msg.message : 'Erreur de signalisation.');
          peerStatusRef.current = 'disconnected';
          setPeerStatus('disconnected');
        }
      };
    };

    connectWs();

    return () => {
      unmounted = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
      }
      stopAll(false);
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
      }
    };
  }, [
    activateRelayFallback,
    clearFallbackTimer,
    createBroadcasterOfferForViewer,
    drawRelayBuffer,
    handleViewerOffer,
    stopAll,
  ]);

  // Broadcaster Relay Encoder Loop (ImageCapture primary + DOM-attached video fallback + Worker timer)
  useEffect(() => {
    if (mode !== 'broadcasting' || !relayNeededByViewer || !localStream) {
      return;
    }

    let cancelled = false;
    let isEncoding = false;

    const videoTrack = localStream.getVideoTracks()[0];
    const ImageCaptureCtor = (window as unknown as { ImageCapture?: new (track: MediaStreamTrack) => ImageCaptureLike })
      .ImageCapture;
    const imageCapture = videoTrack && ImageCaptureCtor ? new ImageCaptureCtor(videoTrack) : null;

    // Attach helper video to DOM with tiny visible opacity so browser never suspends frame decoding
    const helperVideo = document.createElement('video');
    helperVideo.muted = true;
    helperVideo.playsInline = true;
    helperVideo.autoplay = true;
    helperVideo.style.position = 'fixed';
    helperVideo.style.left = '-9999px';
    helperVideo.style.top = '0';
    helperVideo.style.width = '16px';
    helperVideo.style.height = '9px';
    helperVideo.style.opacity = '0.01';
    helperVideo.style.pointerEvents = 'none';
    helperVideo.srcObject = localStream;
    document.body.appendChild(helperVideo);
    void helperVideo.play().catch(() => {});

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { alpha: false });
    const mimeType = getRelayMimeType();

    const encodeAndSend = async () => {
      if (cancelled || isEncoding || !ctx) return;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount >= MAX_WS_BUFFER_BYTES) {
        return;
      }

      isEncoding = true;
      try {
        const cfg = qualityRef.current;
        const targetMax = RESOLUTION_DIMENSIONS[cfg.resolution];

        let bitmap: ImageBitmap | null = null;
        let srcW = 0;
        let srcH = 0;

        if (imageCapture) {
          try {
            bitmap = await imageCapture.grabFrame();
            srcW = bitmap.width;
            srcH = bitmap.height;
          } catch {
            bitmap = null;
          }
        }

        if (!bitmap) {
          if (helperVideo.readyState >= 2 && helperVideo.videoWidth > 0) {
            srcW = helperVideo.videoWidth;
            srcH = helperVideo.videoHeight;
          } else {
            return;
          }
        }

        const scale = Math.min(1, targetMax.width / srcW, targetMax.height / srcH);
        const dstW = Math.max(2, Math.round((srcW * scale) / 2) * 2);
        const dstH = Math.max(2, Math.round((srcH * scale) / 2) * 2);

        if (canvas.width !== dstW || canvas.height !== dstH) {
          canvas.width = dstW;
          canvas.height = dstH;
        }

        if (bitmap) {
          ctx.drawImage(bitmap, 0, 0, dstW, dstH);
          bitmap.close();
        } else {
          ctx.drawImage(helperVideo, 0, 0, dstW, dstH);
        }

        const compressionQuality = getRelayCompressionQuality(cfg.maxBitrateMbps);

        await new Promise<void>((resolve) => {
          canvas.toBlob(
            async (blob) => {
              try {
                if (!cancelled && blob && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < MAX_WS_BUFFER_BYTES) {
                  const buf = await blob.arrayBuffer();
                  if (!cancelled && ws.readyState === WebSocket.OPEN) {
                    ws.send(buf);
                    relayStatsRef.current.frames += 1;
                    relayStatsRef.current.bytes += buf.byteLength;
                    relayStatsRef.current.width = dstW;
                    relayStatsRef.current.height = dstH;
                  }
                }
              } finally {
                resolve();
              }
            },
            mimeType,
            compressionQuality
          );
        });
      } finally {
        isEncoding = false;
      }
    };

    // Send an immediate initial frame, then pace at configured FPS via unthrottled Web Worker
    void encodeAndSend();
    const intervalMs = Math.max(16, Math.round(1000 / qualityConfig.frameRate));
    const stopWorkerTimer = createWorkerTimer(intervalMs, () => {
      void encodeAndSend();
    });

    return () => {
      cancelled = true;
      stopWorkerTimer();
      helperVideo.pause();
      helperVideo.srcObject = null;
      helperVideo.remove();
    };
  }, [mode, relayNeededByViewer, localStream, qualityConfig.frameRate]);

  // Apply quality changes dynamically during an active broadcast
  useEffect(() => {
    if (mode !== 'broadcasting' || !localStreamRef.current) return;

    const dims = RESOLUTION_DIMENSIONS[qualityConfig.resolution];
    const videoTrack = localStreamRef.current.getVideoTracks()[0];
    if (videoTrack) {
      if ('contentHint' in videoTrack) {
        videoTrack.contentHint = qualityConfig.priority === 'maintain-framerate' ? 'motion' : 'detail';
      }
      videoTrack
        .applyConstraints({
          width: { ideal: dims.width },
          height: { ideal: dims.height },
          frameRate: { ideal: qualityConfig.frameRate },
        })
        .catch(() => {});
    }

    for (const [, entry] of broadcasterPeersRef.current) {
      void applySenderParameters(entry.pc, qualityConfig);
    }

    if (roomIdRef.current) {
      sendSignal({
        type: 'quality-updated',
        roomId: roomIdRef.current,
        qualityLabel: formatQualityLabel(qualityConfig),
      });
    }
  }, [qualityConfig, mode, applySenderParameters, sendSignal]);

  // Real-time telemetry (WebRTC getStats or WebSocket relay frame counters)
  useEffect(() => {
    if (mode === 'idle') {
      setTelemetry(null);
      return;
    }

    relayStatsRef.current = { frames: 0, bytes: 0, width: 0, height: 0, lastReset: Date.now() };

    const statsInterval = window.setInterval(async () => {
      if (modeRef.current === 'broadcasting') {
        if (relayNeededByViewer && relayStatsRef.current.width > 0) {
          const now = Date.now();
          const dt = Math.max(0.2, (now - relayStatsRef.current.lastReset) / 1000);
          const fps = Math.round(relayStatsRef.current.frames / dt);
          const bitrateMbps = Number(((relayStatsRef.current.bytes * 8) / dt / 1_000_000).toFixed(2));
          setTelemetry({
            width: relayStatsRef.current.width,
            height: relayStatsRef.current.height,
            fps,
            bitrateMbps,
            rttMs: null,
          });
          relayStatsRef.current.frames = 0;
          relayStatsRef.current.bytes = 0;
          relayStatsRef.current.lastReset = now;
          return;
        }

        const firstPeer = Array.from(broadcasterPeersRef.current.values()).find(
          (p) => p.pc.connectionState === 'connected'
        );
        if (!firstPeer) {
          const track = localStreamRef.current?.getVideoTracks()[0];
          const settings = track?.getSettings();
          if (settings?.width && settings?.height) {
            setTelemetry({
              width: settings.width,
              height: settings.height,
              fps: Math.round(settings.frameRate || qualityRef.current.frameRate),
              bitrateMbps: 0,
              rttMs: null,
            });
          }
          return;
        }

        try {
          const stats = await firstPeer.pc.getStats();
          let width = 0;
          let height = 0;
          let fps = 0;
          let bytesSent = 0;
          let timestamp = 0;
          let rttMs: number | null = null;

          stats.forEach((report) => {
            if (report.type === 'outbound-rtp' && report.kind === 'video') {
              width = report.frameWidth || width;
              height = report.frameHeight || height;
              fps = Math.round(report.framesPerSecond || fps);
              bytesSent = report.bytesSent || 0;
              timestamp = report.timestamp || 0;
            }
            if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
              if (typeof report.currentRoundTripTime === 'number') {
                rttMs = Math.round(report.currentRoundTripTime * 1000);
              }
            }
          });

          let bitrateMbps = 0;
          if (firstPeer.lastTimestamp > 0 && timestamp > firstPeer.lastTimestamp) {
            const dt = (timestamp - firstPeer.lastTimestamp) / 1000;
            const dBytes = Math.max(0, bytesSent - firstPeer.lastBytes);
            bitrateMbps = Number(((dBytes * 8) / dt / 1_000_000).toFixed(2));
          }
          firstPeer.lastBytes = bytesSent;
          firstPeer.lastTimestamp = timestamp;

          if (width > 0 && height > 0) {
            setTelemetry({ width, height, fps, bitrateMbps, rttMs });
          }
        } catch {
          // Ignore stats polling failure
        }
      } else if (modeRef.current === 'watching') {
        if (transportModeRef.current === 'relay') {
          const now = Date.now();
          const dt = Math.max(0.2, (now - relayStatsRef.current.lastReset) / 1000);
          if (relayStatsRef.current.width > 0) {
            const fps = Math.round(relayStatsRef.current.frames / dt);
            const bitrateMbps = Number(((relayStatsRef.current.bytes * 8) / dt / 1_000_000).toFixed(2));
            setTelemetry({
              width: relayStatsRef.current.width,
              height: relayStatsRef.current.height,
              fps,
              bitrateMbps,
              rttMs: null,
            });
          }
          relayStatsRef.current.frames = 0;
          relayStatsRef.current.bytes = 0;
          relayStatsRef.current.lastReset = now;
          return;
        }

        if (!viewerPeerRef.current) return;
        const entry = viewerPeerRef.current;
        try {
          const stats = await entry.pc.getStats();
          let width = 0;
          let height = 0;
          let fps = 0;
          let bytesReceived = 0;
          let timestamp = 0;
          let rttMs: number | null = null;

          stats.forEach((report) => {
            if (report.type === 'inbound-rtp' && report.kind === 'video') {
              width = report.frameWidth || width;
              height = report.frameHeight || height;
              fps = Math.round(report.framesPerSecond || fps);
              bytesReceived = report.bytesReceived || 0;
              timestamp = report.timestamp || 0;
            }
            if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
              if (typeof report.currentRoundTripTime === 'number') {
                rttMs = Math.round(report.currentRoundTripTime * 1000);
              }
            }
          });

          let bitrateMbps = 0;
          if (entry.lastTimestamp > 0 && timestamp > entry.lastTimestamp) {
            const dt = (timestamp - entry.lastTimestamp) / 1000;
            const dBytes = Math.max(0, bytesReceived - entry.lastBytes);
            bitrateMbps = Number(((dBytes * 8) / dt / 1_000_000).toFixed(2));
          }
          entry.lastBytes = bytesReceived;
          entry.lastTimestamp = timestamp;

          if (width > 0 && height > 0) {
            setTelemetry({ width, height, fps, bitrateMbps, rttMs });
          }
        } catch {
          // Ignore stats polling failure
        }
      }
    }, 1000);

    return () => clearInterval(statsInterval);
  }, [mode, relayNeededByViewer]);

  const startBroadcast = useCallback(async () => {
    setErrorMessage(null);

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      setErrorMessage(
        "La capture d'écran n'est pas prise en charge par ce navigateur ou nécessite une fenêtre sécurisée (HTTPS)."
      );
      return;
    }

    if (!wsConnected) {
      setErrorMessage('Connexion au serveur de signalisation en cours. Réessayez dans un instant.');
      return;
    }

    stopAll(true);

    const cfg = qualityRef.current;
    const dims = RESOLUTION_DIMENSIONS[cfg.resolution];

    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: dims.width },
          height: { ideal: dims.height },
          frameRate: { ideal: cfg.frameRate },
        },
        audio: cfg.includeAudio
          ? {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            }
          : false,
      });

      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) {
        if ('contentHint' in videoTrack) {
          videoTrack.contentHint = cfg.priority === 'maintain-framerate' ? 'motion' : 'detail';
        }
        videoTrack.onended = () => {
          stopAll(true);
        };
      }

      localStreamRef.current = stream;
      setLocalStream(stream);

      sendSignal({
        type: 'create-room',
        qualityLabel: formatQualityLabel(cfg),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError') {
        setErrorMessage("Partage d'écran annulé ou refusé par le navigateur.");
      } else {
        setErrorMessage("Impossible de démarrer la capture d'écran sur cet appareil.");
      }
    }
  }, [sendSignal, stopAll, wsConnected]);

  const joinBroadcast = useCallback(
    (code: string) => {
      const normalized = code.trim().toUpperCase();
      if (normalized.length < 4) {
        setErrorMessage('Saisissez un code de diffusion valide (6 caractères).');
        return;
      }
      if (!wsConnected) {
        setErrorMessage('Serveur de signalisation déconnecté. Reconnexion en cours…');
        return;
      }

      setErrorMessage(null);
      stopAll(true);
      sendSignal({ type: 'join-room', roomId: normalized });
    },
    [sendSignal, stopAll, wsConnected]
  );

  const refreshRooms = useCallback(() => {
    sendSignal({ type: 'list-rooms' });
  }, [sendSignal]);

  return {
    wsConnected,
    mode,
    transportMode,
    relayNeededByViewer,
    hasRelayFrame,
    setRelayCanvasRef,
    markP2PVideoPlaying,
    roomId,
    remoteQualityLabel,
    viewerCount,
    peerStatus,
    activeRooms,
    localStream,
    remoteStream,
    telemetry,
    errorMessage,
    clearError: () => setErrorMessage(null),
    startBroadcast,
    joinBroadcast,
    switchToRelay: activateRelayFallback,
    stopAll: () => stopAll(true),
    refreshRooms,
  };
}
