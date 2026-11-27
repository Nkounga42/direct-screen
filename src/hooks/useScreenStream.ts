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

const P2P_FALLBACK_TIMEOUT_MS = 4500;
const MAX_WS_BUFFER_BYTES = 512 * 1024;

interface PeerEntry {
  pc: RTCPeerConnection;
  pendingCandidates: RTCIceCandidateInit[];
  lastBytes: number;
  lastTimestamp: number;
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

function getRelayCompressionQuality(maxBitrateMbps: number): number {
  // Map 1..15 Mbps to 0.42..0.88 compression quality
  const normalized = Math.min(1, Math.max(0, (maxBitrateMbps - 1) / 14));
  return Number((0.42 + normalized * 0.46).toFixed(2));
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
  const roomIdRef = useRef<string | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const qualityRef = useRef<StreamQualityConfig>(qualityConfig);

  // Canvas ref for zero-lag relay playback
  const relayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const latestRelayBufferRef = useRef<ArrayBuffer | null>(null);
  const decodingRelayRef = useRef(false);
  const relayStatsRef = useRef({ frames: 0, bytes: 0, width: 0, height: 0, lastReset: Date.now() });

  // Broadcaster maintains one PeerConnection per viewerId
  const broadcasterPeersRef = useRef<Map<string, PeerEntry>>(new Map());
  // Viewer maintains one PeerConnection to the broadcaster
  const viewerPeerRef = useRef<PeerEntry | null>(null);
  const viewerIdRef = useRef<string | null>(null);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    transportModeRef.current = transportMode;
  }, [transportMode]);

  useEffect(() => {
    peerStatusRef.current = peerStatus;
  }, [peerStatus]);

  useEffect(() => {
    roomIdRef.current = roomId;
  }, [roomId]);

  useEffect(() => {
    qualityRef.current = qualityConfig;
  }, [qualityConfig]);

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
        // Some browsers restrict partial encoding parameters; ignore gracefully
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

    // Close failing WebRTC peer and switch cleanly to WebSocket server relay
    if (viewerPeerRef.current) {
      viewerPeerRef.current.pc.onicecandidate = null;
      viewerPeerRef.current.pc.ontrack = null;
      viewerPeerRef.current.pc.onconnectionstatechange = null;
      viewerPeerRef.current.pc.oniceconnectionstatechange = null;
      viewerPeerRef.current.pc.close();
      viewerPeerRef.current = null;
    }

    setRemoteStream(null);
    setTransportMode('relay');
    transportModeRef.current = 'relay';
    setErrorMessage(null);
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

      latestRelayBufferRef.current = null;
      decodingRelayRef.current = false;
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
    const buffer = latestRelayBufferRef.current;
    if (!buffer) return;

    latestRelayBufferRef.current = null;
    decodingRelayRef.current = true;

    try {
      const blob = new Blob([buffer]);
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        const canvas = relayCanvasRef.current;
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
        bitmap.close();
      } else {
        const url = URL.createObjectURL(blob);
        await new Promise<void>((resolve) => {
          const img = new Image();
          img.onload = () => {
            const canvas = relayCanvasRef.current;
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
        setPeerStatus('connected');
      }
    } catch {
      // Ignore malformed/partial frame
    } finally {
      decodingRelayRef.current = false;
      // If a newer frame arrived while decoding, render it immediately
      if (latestRelayBufferRef.current) {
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
          setPeerStatus('connected');
        } else if (states.includes('connecting')) {
          setPeerStatus('connecting');
        } else {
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
      // If already switched to relay mode, ignore late WebRTC offers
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
          setRemoteStream(inboundStream);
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

        if (connState === 'connected' || iceState === 'connected' || iceState === 'completed') {
          clearFallbackTimer();
          setPeerStatus('connected');
          setErrorMessage(null);
        } else if (connState === 'failed' || iceState === 'failed') {
          // Seamless automatic switch to low-latency WebSocket relay!
          activateRelayFallback();
        } else if (connState === 'connecting' || connState === 'new') {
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
    [activateRelayFallback, clearFallbackTimer, sendSignal]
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
        // Binary video frame received over WebSocket relay
        if (event.data instanceof ArrayBuffer) {
          if (modeRef.current === 'watching' && transportModeRef.current === 'relay') {
            latestRelayBufferRef.current = event.data;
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
            setPeerStatus('connected');
          }
          return;
        }

        if (type === 'relay-started') {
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
          setRoomId(joinedRoomId);
          setRemoteQualityLabel(typeof msg.qualityLabel === 'string' ? msg.qualityLabel : null);
          setMode('watching');
          setTransportMode('p2p');
          transportModeRef.current = 'p2p';
          setHasRelayFrame(false);
          setPeerStatus('connecting');
          setErrorMessage(null);

          // Automatically fall back to WebSocket server relay if direct WebRTC P2P is blocked by NAT/firewall
          clearFallbackTimer();
          p2pFallbackTimerRef.current = window.setTimeout(() => {
            if (modeRef.current === 'watching' && peerStatusRef.current !== 'connected') {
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

  // Broadcaster Relay Encoder Loop (runs only when at least 1 viewer falls back to WebSocket relay)
  useEffect(() => {
    if (mode !== 'broadcasting' || !relayNeededByViewer || !localStream) {
      return;
    }

    let cancelled = false;
    let isEncoding = false;

    const hiddenVideo = document.createElement('video');
    hiddenVideo.muted = true;
    hiddenVideo.playsInline = true;
    hiddenVideo.srcObject = localStream;
    void hiddenVideo.play().catch(() => {});

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { alpha: false });
    const mimeType = getRelayMimeType();

    let timerId: number | null = null;

    const tick = () => {
      if (cancelled) return;
      const cfg = qualityRef.current;
      const intervalMs = Math.max(16, Math.round(1000 / cfg.frameRate));

      const ws = wsRef.current;
      const ready =
        !isEncoding &&
        ws &&
        ws.readyState === WebSocket.OPEN &&
        ws.bufferedAmount < MAX_WS_BUFFER_BYTES &&
        hiddenVideo.readyState >= 2 &&
        hiddenVideo.videoWidth > 0 &&
        ctx;

      if (ready) {
        const targetMax = RESOLUTION_DIMENSIONS[cfg.resolution];
        const srcW = hiddenVideo.videoWidth;
        const srcH = hiddenVideo.videoHeight;
        const scale = Math.min(1, targetMax.width / srcW, targetMax.height / srcH);
        const dstW = Math.max(2, Math.round((srcW * scale) / 2) * 2);
        const dstH = Math.max(2, Math.round((srcH * scale) / 2) * 2);

        if (canvas.width !== dstW || canvas.height !== dstH) {
          canvas.width = dstW;
          canvas.height = dstH;
        }

        ctx.drawImage(hiddenVideo, 0, 0, dstW, dstH);
        isEncoding = true;
        const quality = getRelayCompressionQuality(cfg.maxBitrateMbps);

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
              isEncoding = false;
            }
          },
          mimeType,
          quality
        );
      }

      timerId = window.setTimeout(tick, intervalMs);
    };

    timerId = window.setTimeout(tick, 30);

    return () => {
      cancelled = true;
      if (timerId) clearTimeout(timerId);
      hiddenVideo.pause();
      hiddenVideo.srcObject = null;
    };
  }, [mode, relayNeededByViewer, localStream]);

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
        .catch(() => {
          // Some capture sources keep native ratio; encoding parameters below still apply
        });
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
    relayCanvasRef,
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
