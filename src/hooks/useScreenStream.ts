import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActiveRoomSummary,
  PeerStatus,
  RESOLUTION_DIMENSIONS,
  StreamMode,
  StreamQualityConfig,
  StreamTelemetry,
  formatQualityLabel,
} from '../types/stream';

const ICE_SERVERS: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ],
  iceCandidatePoolSize: 4,
};

interface PeerEntry {
  pc: RTCPeerConnection;
  pendingCandidates: RTCIceCandidateInit[];
  lastBytes: number;
  lastTimestamp: number;
}

export function useScreenStream(qualityConfig: StreamQualityConfig) {
  const [wsConnected, setWsConnected] = useState(false);
  const [mode, setMode] = useState<StreamMode>('idle');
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
  const modeRef = useRef<StreamMode>('idle');
  const roomIdRef = useRef<string | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const qualityRef = useRef<StreamQualityConfig>(qualityConfig);

  // Broadcaster maintains one PeerConnection per viewerId
  const broadcasterPeersRef = useRef<Map<string, PeerEntry>>(new Map());
  // Viewer maintains one PeerConnection to the broadcaster
  const viewerPeerRef = useRef<PeerEntry | null>(null);
  const viewerIdRef = useRef<string | null>(null);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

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
      entry.pc.close();
    }
    broadcasterPeersRef.current.clear();

    if (viewerPeerRef.current) {
      viewerPeerRef.current.pc.onicecandidate = null;
      viewerPeerRef.current.pc.ontrack = null;
      viewerPeerRef.current.pc.onconnectionstatechange = null;
      viewerPeerRef.current.pc.close();
      viewerPeerRef.current = null;
    }
    viewerIdRef.current = null;
  }, []);

  const stopAll = useCallback(
    (notifyServer = true) => {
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

      setLocalStream(null);
      setRemoteStream(null);
      setRoomId(null);
      setRemoteQualityLabel(null);
      setViewerCount(0);
      setPeerStatus('disconnected');
      setTelemetry(null);
      setMode('idle');
    },
    [closeAllPeers, sendSignal]
  );

  const createBroadcasterOfferForViewer = useCallback(
    async (targetViewerId: string, activeRoomId: string) => {
      const stream = localStreamRef.current;
      if (!stream) return;

      // Clean up any stale entry for the same viewerId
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

      pc.onconnectionstatechange = () => {
        const states = Array.from(broadcasterPeersRef.current.values()).map((p) => p.pc.connectionState);
        if (states.includes('connected')) {
          setPeerStatus('connected');
        } else if (states.includes('connecting')) {
          setPeerStatus('connecting');
        } else {
          setPeerStatus('waiting');
        }
      };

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
        // Minimize playout jitter buffer for ultra-low latency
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

      pc.onconnectionstatechange = () => {
        const state = pc.connectionState;
        if (state === 'connected') {
          setPeerStatus('connected');
        } else if (state === 'connecting' || state === 'new') {
          setPeerStatus('connecting');
        } else if (state === 'failed') {
          setPeerStatus('disconnected');
          setErrorMessage('La connexion directe entre les appareils a échoué (pare-feu ou réseau restrictif).');
        } else if (state === 'disconnected') {
          setPeerStatus('connecting');
        }
      };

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
    [sendSignal]
  );

  // WebSocket signaling lifecycle
  useEffect(() => {
    let unmounted = false;

    const connectWs = () => {
      if (unmounted) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws`;
      const ws = new WebSocket(wsUrl);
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
          setPeerStatus('waiting');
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
          setPeerStatus('connecting');
          setErrorMessage(null);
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
  }, [createBroadcasterOfferForViewer, handleViewerOffer, stopAll]);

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

  // Real-time WebRTC telemetry via getStats()
  useEffect(() => {
    if (mode === 'idle') {
      setTelemetry(null);
      return;
    }

    const statsInterval = window.setInterval(async () => {
      if (modeRef.current === 'broadcasting') {
        const firstPeer = Array.from(broadcasterPeersRef.current.values())[0];
        if (!firstPeer) {
          // Report local track resolution/fps while waiting for viewer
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
      } else if (modeRef.current === 'watching' && viewerPeerRef.current) {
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
  }, [mode]);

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
    stopAll: () => stopAll(true),
    refreshRooms,
  };
}
