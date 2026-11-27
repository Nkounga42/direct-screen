import { FormEvent, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Link2,
  Maximize2,
  Minimize2,
  Monitor,
  MonitorOff,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Square,
  Tv,
  Volume2,
  VolumeX,
  AlertCircle,
} from 'lucide-react';
import { QualityPanel } from './components/QualityPanel';
import { useScreenStream } from './hooks/useScreenStream';
import {
  DEFAULT_QUALITY_CONFIG,
  StreamQualityConfig,
  formatQualityLabel,
} from './types/stream';

export default function App() {
  const [qualityConfig, setQualityConfig] = useState<StreamQualityConfig>(DEFAULT_QUALITY_CONFIG);
  const [showConfig, setShowConfig] = useState(false);
  const [showWatchPrompt, setShowWatchPrompt] = useState(false);
  const [codeInput, setCodeInput] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [autoplayMutedNotice, setAutoplayMutedNotice] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [p2pVideoReady, setP2pVideoReady] = useState(false);

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const playerContainerRef = useRef<HTMLDivElement | null>(null);
  const autoJoinedRoomRef = useRef<string | null>(null);

  const {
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
    clearError,
    startBroadcast,
    joinBroadcast,
    switchToRelay,
    stopAll,
    refreshRooms,
  } = useScreenStream(qualityConfig);

  // Check URL ?room=XXXXXX on initial load
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const roomParam = params.get('room')?.trim().toUpperCase();
    if (roomParam && roomParam.length >= 4) {
      setCodeInput(roomParam);
      setShowWatchPrompt(true);
      if (wsConnected && autoJoinedRoomRef.current !== roomParam) {
        autoJoinedRoomRef.current = roomParam;
        joinBroadcast(roomParam);
      }
    }
  }, [wsConnected, joinBroadcast]);

  // Attach local broadcast preview stream
  useEffect(() => {
    const video = localVideoRef.current;
    if (!video) return;
    if (localStream) {
      video.srcObject = localStream;
      void video.play().catch(() => {});
    } else {
      video.srcObject = null;
    }
  }, [localStream]);

  // Attach remote incoming stream with autoplay resilience
  useEffect(() => {
    const video = remoteVideoRef.current;
    if (!video) return;
    if (!remoteStream) {
      video.srcObject = null;
      setAutoplayMutedNotice(false);
      setP2pVideoReady(false);
      return;
    }

    video.srcObject = remoteStream;
    video.muted = isMuted;

    video.play().catch(async () => {
      // Fallback: mute if browser blocks unmuted autoplay
      video.muted = true;
      setIsMuted(true);
      setAutoplayMutedNotice(true);
      try {
        await video.play();
      } catch {
        // User interaction will trigger play
      }
    });
  }, [remoteStream, isMuted]);

  // Fullscreen change listener
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const handleBroadcastButton = () => {
    if (mode === 'broadcasting') {
      stopAll();
      return;
    }
    setShowWatchPrompt(false);
    void startBroadcast();
  };

  const handleWatchButton = () => {
    if (mode === 'watching') {
      stopAll();
      setShowWatchPrompt(true);
      return;
    }
    if (mode === 'broadcasting') {
      stopAll();
    }
    clearError();
    setShowWatchPrompt((prev) => !prev);
    refreshRooms();
  };

  const handleToggleConfig = () => {
    setShowConfig((prev) => !prev);
  };

  const handleJoinSubmit = (e: FormEvent) => {
    e.preventDefault();
    joinBroadcast(codeInput);
  };

  const handleCopyCode = async () => {
    if (!roomId) return;
    try {
      await navigator.clipboard.writeText(roomId);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleCopyLink = async () => {
    if (!roomId) return;
    const shareUrl = `${window.location.origin}${window.location.pathname}?room=${roomId}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const toggleMute = () => {
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    setAutoplayMutedNotice(false);
    if (remoteVideoRef.current) {
      remoteVideoRef.current.muted = nextMuted;
    }
  };

  const toggleFullscreen = async () => {
    const container = playerContainerRef.current;
    if (!container) return;
    try {
      if (!document.fullscreenElement) {
        await container.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Ignore fullscreen restrictions
    }
  };

  const hasRemoteAudio = Boolean(remoteStream && remoteStream.getAudioTracks().length > 0);

  return (
    <div className="min-h-screen bg-[#0B0E14] text-slate-100 flex flex-col">
      {/* Top Bar */}
      <header className="border-b border-white/8 bg-[#0B0E14]">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-8">
          <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
            <Monitor className="w-5 h-5 text-blue-500 shrink-0" />
            <span className="text-lg font-bold tracking-tight text-white">ÉcranDirect</span>
          </div>

          <div className="hidden sm:flex items-center gap-3 text-xs text-slate-400 whitespace-nowrap">
            <span>Qualité active :</span>
            <span className="font-mono text-slate-200 tabular-nums">
              {formatQualityLabel(qualityConfig)}
            </span>
          </div>
        </div>
      </header>

      {/* Main Workspace */}
      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8 flex flex-col gap-6">
        {/* Simple 3-Button Control Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-white/8">
          <div>
            <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-white">
              Partage d&apos;écran temps réel
            </h1>
            <p className="text-sm text-slate-400 mt-1">
              Diffusez depuis cet appareil ou lisez le flux en direct sur un autre écran.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {/* Button 1: Diffuser */}
            <button
              type="button"
              onClick={handleBroadcastButton}
              className={`h-11 px-5 rounded-lg text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 ${
                mode === 'broadcasting'
                  ? 'bg-red-600 hover:bg-red-500 text-white'
                  : 'bg-blue-600 hover:bg-blue-500 text-white'
              }`}
            >
              {mode === 'broadcasting' ? (
                <>
                  <Square className="w-4 h-4 fill-current shrink-0" />
                  <span>Arrêter</span>
                </>
              ) : (
                <>
                  <Monitor className="w-4 h-4 shrink-0" />
                  <span>Diffuser</span>
                </>
              )}
            </button>

            {/* Button 2: Lire */}
            <button
              type="button"
              onClick={handleWatchButton}
              className={`h-11 px-5 rounded-lg text-sm font-semibold inline-flex items-center justify-center gap-2 border transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 ${
                mode === 'watching' || showWatchPrompt
                  ? 'bg-white text-slate-950 border-white'
                  : 'bg-[#131822] hover:bg-[#1A2130] text-slate-100 border-white/12'
              }`}
            >
              {mode === 'watching' ? (
                <>
                  <MonitorOff className="w-4 h-4 shrink-0" />
                  <span>Quitter la lecture</span>
                </>
              ) : (
                <>
                  <Play className="w-4 h-4 shrink-0" />
                  <span>Lire</span>
                </>
              )}
            </button>

            {/* Button 3: Configuration qualité */}
            <button
              type="button"
              onClick={handleToggleConfig}
              aria-expanded={showConfig}
              className={`h-11 px-4 rounded-lg text-sm font-medium inline-flex items-center justify-center gap-2 border transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 ${
                showConfig
                  ? 'bg-blue-500/15 border-blue-500/60 text-blue-200'
                  : 'bg-[#131822] hover:bg-[#1A2130] text-slate-200 border-white/12'
              }`}
            >
              <SlidersHorizontal className="w-4 h-4 shrink-0" />
              <span>Qualité</span>
            </button>
          </div>
        </div>

        {/* Error Alert (if any) */}
        {errorMessage && (
          <div
            role="alert"
            className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg bg-red-500/10 border border-red-500/30 text-sm text-red-200"
          >
            <div className="flex items-center gap-2.5">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
              <span>{errorMessage}</span>
            </div>
            <button
              type="button"
              onClick={clearError}
              className="text-xs font-medium text-red-300 hover:text-white whitespace-nowrap cursor-pointer"
            >
              Fermer
            </button>
          </div>
        )}

        {/* Configuration Drawer */}
        {showConfig && (
          <QualityPanel
            config={qualityConfig}
            onChange={setQualityConfig}
            isLiveBroadcast={mode === 'broadcasting'}
            onClose={() => setShowConfig(false)}
          />
        )}

        {/* Watch / Lire Connection Bar (when user clicks Lire and not yet watching) */}
        {showWatchPrompt && mode !== 'watching' && (
          <section
            aria-label="Rejoindre une diffusion"
            className="bg-[#131822] border border-white/10 rounded-xl p-5 sm:p-6 flex flex-col gap-5"
          >
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
              <div className="flex-1">
                <h2 className="text-base font-semibold text-white">
                  Lire le flux d&apos;un autre appareil
                </h2>
                <p className="text-xs text-slate-400 mt-1">
                  Entrez le code affiché sur l&apos;appareil qui diffuse, ou sélectionnez une diffusion active ci-dessous.
                </p>
              </div>

              <form onSubmit={handleJoinSubmit} className="flex items-center gap-2.5">
                <input
                  type="text"
                  value={codeInput}
                  onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
                  placeholder="CODE (EX: K7M9P2)"
                  maxLength={8}
                  aria-label="Code de diffusion"
                  className="h-11 w-44 sm:w-48 px-3.5 rounded-lg bg-[#0B0E14] border border-white/15 focus:border-blue-500 focus:outline-none text-sm font-mono uppercase tracking-widest text-white placeholder:text-slate-500 placeholder:tracking-normal"
                />
                <button
                  type="submit"
                  className="h-11 px-5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Connecter
                </button>
              </form>
            </div>

            {/* Active Streams on Server */}
            <div className="pt-4 border-t border-white/8">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-medium text-slate-400">
                  Diffusions disponibles ({activeRooms.length})
                </span>
                <button
                  type="button"
                  onClick={refreshRooms}
                  className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-white transition-colors cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Actualiser</span>
                </button>
              </div>

              {activeRooms.length === 0 ? (
                <div className="text-xs text-slate-500 py-2">
                  Aucune diffusion en cours pour le moment. Lancez « Diffuser » sur votre premier appareil.
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {activeRooms.map((r) => (
                    <div
                      key={r.roomId}
                      className="flex items-center justify-between gap-3 px-4 py-3 rounded-lg bg-[#0B0E14] border border-white/8"
                    >
                      <div className="min-w-0">
                        <div className="font-mono text-sm font-semibold text-white tracking-wider">
                          {r.roomId}
                        </div>
                        <div className="text-xs text-slate-400 truncate mt-0.5">
                          {r.qualityLabel}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setCodeInput(r.roomId);
                          joinBroadcast(r.roomId);
                        }}
                        className="h-9 px-3.5 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Regarder
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}

        {/* Broadcaster Share Bar */}
        {mode === 'broadcasting' && roomId && (
          <section
            aria-label="Informations de partage"
            className="bg-[#131822] border border-white/10 rounded-xl px-5 py-4 flex flex-col md:flex-row md:items-center justify-between gap-4"
          >
            <div className="flex flex-wrap items-center gap-4">
              <div>
                <div className="text-xs text-slate-400">Code à saisir sur l&apos;autre appareil</div>
                <div className="font-mono text-2xl font-bold tracking-[0.2em] text-white mt-0.5">
                  {roomId}
                </div>
              </div>

              <div className="hidden sm:block h-9 w-px bg-white/10" />

              <div className="text-xs text-slate-300 space-y-1">
                <div className="flex items-center gap-2">
                  <span
                    className={`inline-block w-2 h-2 rounded-full ${
                      peerStatus === 'connected' ? 'bg-emerald-500' : 'bg-amber-400'
                    }`}
                  />
                  <span>
                    {peerStatus === 'connected'
                      ? `${viewerCount} appareil${viewerCount > 1 ? 's' : ''} connecté${viewerCount > 1 ? 's' : ''}`
                      : 'En attente de connexion du second appareil'}
                  </span>
                </div>
                <div className="text-slate-400">
                  Ouvrez cette page sur l&apos;autre appareil puis cliquez sur « Lire ».
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={handleCopyCode}
                className="h-10 px-4 rounded-lg bg-[#0B0E14] hover:bg-white/5 border border-white/12 text-xs font-medium text-slate-200 inline-flex items-center gap-2 transition-colors whitespace-nowrap cursor-pointer"
              >
                {copiedCode ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                ) : (
                  <Copy className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>{copiedCode ? 'Code copié' : 'Copier le code'}</span>
              </button>

              <button
                type="button"
                onClick={handleCopyLink}
                className="h-10 px-4 rounded-lg bg-[#0B0E14] hover:bg-white/5 border border-white/12 text-xs font-medium text-slate-200 inline-flex items-center gap-2 transition-colors whitespace-nowrap cursor-pointer"
              >
                {copiedLink ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                ) : (
                  <Link2 className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>{copiedLink ? 'Lien copié' : 'Copier le lien direct'}</span>
              </button>
            </div>
          </section>
        )}

        {/* Dominant 16:9 Video Stage */}
        <section
          ref={playerContainerRef}
          aria-label="Zone vidéo"
          className="relative w-full aspect-video bg-[#07090D] border border-white/10 rounded-xl overflow-hidden flex items-center justify-center"
        >
          {/* Mode: Broadcasting Local Preview */}
          {mode === 'broadcasting' && (
            <>
              <video
                ref={localVideoRef}
                autoPlay
                playsInline
                muted
                className="w-full h-full object-contain bg-black"
              />
              <div className="absolute top-3 left-3 px-3 py-1.5 rounded-md bg-black/75 border border-white/10 text-xs font-medium text-white flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
                <span>Aperçu de votre diffusion</span>
              </div>
            </>
          )}

          {/* Mode: Watching Remote Stream */}
          {mode === 'watching' && (
            <>
              {transportMode === 'p2p' ? (
                <video
                  ref={remoteVideoRef}
                  autoPlay
                  playsInline
                  muted={isMuted}
                  onLoadedData={(e) => {
                    if (e.currentTarget.videoWidth > 0) {
                      setP2pVideoReady(true);
                      markP2PVideoPlaying();
                    }
                  }}
                  onResize={(e) => {
                    if (e.currentTarget.videoWidth > 0) {
                      setP2pVideoReady(true);
                      markP2PVideoPlaying();
                    }
                  }}
                  onPlaying={(e) => {
                    if (e.currentTarget.videoWidth > 0) {
                      setP2pVideoReady(true);
                      markP2PVideoPlaying();
                    }
                  }}
                  className="w-full h-full object-contain bg-black"
                />
              ) : (
                <canvas
                  ref={setRelayCanvasRef}
                  className="w-full h-full object-contain bg-black"
                />
              )}

              {((transportMode === 'p2p' && !p2pVideoReady) ||
                (transportMode === 'relay' && !hasRelayFrame)) && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center bg-[#07090D]">
                  <Tv className="w-10 h-10 text-blue-400" />
                  <div className="text-sm font-medium text-white">
                    {transportMode === 'relay'
                      ? `Réception du flux ${roomId} via le relais serveur…`
                      : `Connexion au flux ${roomId} en cours…`}
                  </div>
                  <div className="text-xs text-slate-400 max-w-sm">
                    {transportMode === 'relay'
                      ? 'Mode relais sécurisé activé. En attente de la première image de l’appareil source…'
                      : 'Négociation directe avec bascule automatique sur relais serveur si le réseau bloque le P2P.'}
                  </div>
                  {transportMode === 'p2p' && (
                    <button
                      type="button"
                      onClick={switchToRelay}
                      className="mt-1 px-3.5 py-1.5 rounded-lg bg-[#131822] hover:bg-[#1A2130] border border-white/12 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                    >
                      Passer immédiatement en relais serveur
                    </button>
                  )}
                </div>
              )}

              {/* Unmute helper if browser blocked autoplay with sound */}
              {transportMode === 'p2p' && p2pVideoReady && autoplayMutedNotice && hasRemoteAudio && (
                <button
                  type="button"
                  onClick={toggleMute}
                  className="absolute top-4 left-4 px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold inline-flex items-center gap-2 shadow-lg cursor-pointer"
                >
                  <Volume2 className="w-4 h-4" />
                  <span>Activer le son du flux</span>
                </button>
              )}

              {/* Video Overlay Controls */}
              {((transportMode === 'p2p' && p2pVideoReady) ||
                (transportMode === 'relay' && hasRelayFrame)) && (
                <div className="absolute bottom-3 right-3 flex items-center gap-2">
                  {transportMode === 'p2p' && hasRemoteAudio && (
                    <button
                      type="button"
                      onClick={toggleMute}
                      aria-label={isMuted ? 'Activer le son' : 'Couper le son'}
                      className="h-9 px-3 rounded-lg bg-black/75 hover:bg-black border border-white/15 text-xs font-medium text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      {isMuted ? (
                        <VolumeX className="w-4 h-4 text-slate-300" />
                      ) : (
                        <Volume2 className="w-4 h-4 text-blue-400" />
                      )}
                      <span>{isMuted ? 'Muet' : 'Son'}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={toggleFullscreen}
                    aria-label={isFullscreen ? 'Quitter le plein écran' : 'Plein écran'}
                    className="h-9 px-3 rounded-lg bg-black/75 hover:bg-black border border-white/15 text-xs font-medium text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    {isFullscreen ? (
                      <Minimize2 className="w-4 h-4" />
                    ) : (
                      <Maximize2 className="w-4 h-4" />
                    )}
                    <span>{isFullscreen ? 'Réduire' : 'Plein écran'}</span>
                  </button>
                </div>
              )}
            </>
          )}

          {/* Mode: Idle Placeholder */}
          {mode === 'idle' && (
            <div className="max-w-lg px-6 py-10 text-center flex flex-col items-center gap-4">
              <div className="w-12 h-12 rounded-xl bg-[#131822] border border-white/10 flex items-center justify-center">
                <Tv className="w-6 h-6 text-blue-400" />
              </div>
              <div>
                <h2 className="text-base sm:text-lg font-semibold text-white">
                  Prêt pour la diffusion en temps réel
                </h2>
                <p className="text-sm text-slate-400 mt-1.5 leading-relaxed">
                  Cliquez sur <strong className="text-slate-200 font-medium">Diffuser</strong> sur
                  l&apos;appareil dont vous souhaitez partager l&apos;écran, puis cliquez sur{' '}
                  <strong className="text-slate-200 font-medium">Lire</strong> sur le second appareil.
                </p>
              </div>

              {activeRooms.length > 0 && !showWatchPrompt && (
                <button
                  type="button"
                  onClick={() => setShowWatchPrompt(true)}
                  className="mt-1 px-4 py-2 rounded-lg bg-[#131822] hover:bg-[#1A2130] border border-white/12 text-xs font-medium text-blue-300 transition-colors cursor-pointer"
                >
                  {activeRooms.length} diffusion{activeRooms.length > 1 ? 's' : ''} active
                  {activeRooms.length > 1 ? 's' : ''} détectée{activeRooms.length > 1 ? 's' : ''} — Voir
                </button>
              )}
            </div>
          )}
        </section>

        {/* Live Unboxed Telemetry Footer (only when actively streaming/watching) */}
        {mode !== 'idle' && (
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400 px-1">
            <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
              {telemetry ? (
                <>
                  <span className="text-slate-200">
                    {telemetry.width}×{telemetry.height}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{telemetry.fps} fps</span>
                  {telemetry.bitrateMbps > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{telemetry.bitrateMbps.toFixed(2)} Mbps</span>
                    </>
                  )}
                  {telemetry.rttMs !== null && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-emerald-400">Latence réseau {telemetry.rttMs} ms</span>
                    </>
                  )}
                </>
              ) : (
                <span>
                  {mode === 'broadcasting'
                    ? `Profil configuré : ${formatQualityLabel(qualityConfig)}`
                    : remoteQualityLabel
                    ? `Profil source : ${remoteQualityLabel}`
                    : 'Mesure du flux en cours…'}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {mode === 'watching' && roomId && (
                <span>
                  {transportMode === 'relay' ? 'Relais serveur' : 'WebRTC direct'}{' '}
                  <span aria-hidden="true">·</span> Salle{' '}
                  <span className="font-mono text-slate-200">{roomId}</span>
                </span>
              )}
              {mode === 'broadcasting' && (
                <span>
                  {relayNeededByViewer
                    ? 'Relais serveur actif · '
                    : ''}
                  Qualité ajustable en direct via le bouton « Qualité »
                </span>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
