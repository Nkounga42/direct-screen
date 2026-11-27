export type QualityPresetId = 'low-latency' | 'balanced' | 'high' | 'ultra' | 'custom';

export type ResolutionOption = '480p' | '720p' | '1080p' | '1440p';

export type DegradationPriority = 'maintain-framerate' | 'maintain-resolution';

export interface StreamQualityConfig {
  preset: QualityPresetId;
  resolution: ResolutionOption;
  frameRate: 15 | 30 | 60;
  maxBitrateMbps: number;
  priority: DegradationPriority;
  includeAudio: boolean;
}

export interface QualityPresetDefinition {
  id: Exclude<QualityPresetId, 'custom'>;
  label: string;
  summary: string;
  config: StreamQualityConfig;
}

export const RESOLUTION_DIMENSIONS: Record<ResolutionOption, { width: number; height: number; label: string }> = {
  '480p': { width: 854, height: 480, label: '480p' },
  '720p': { width: 1280, height: 720, label: '720p HD' },
  '1080p': { width: 1920, height: 1080, label: '1080p Full HD' },
  '1440p': { width: 2560, height: 1440, label: '1440p QHD' },
};

export const QUALITY_PRESETS: QualityPresetDefinition[] = [
  {
    id: 'low-latency',
    label: 'Faible latence',
    summary: '720p · 60 fps · Fluidité maximale',
    config: {
      preset: 'low-latency',
      resolution: '720p',
      frameRate: 60,
      maxBitrateMbps: 2.5,
      priority: 'maintain-framerate',
      includeAudio: false,
    },
  },
  {
    id: 'balanced',
    label: 'Équilibré',
    summary: '1080p · 30 fps · Usage quotidien',
    config: {
      preset: 'balanced',
      resolution: '1080p',
      frameRate: 30,
      maxBitrateMbps: 4.5,
      priority: 'maintain-framerate',
      includeAudio: true,
    },
  },
  {
    id: 'high',
    label: 'Haute définition',
    summary: '1080p · 60 fps · Mouvement & clarté',
    config: {
      preset: 'high',
      resolution: '1080p',
      frameRate: 60,
      maxBitrateMbps: 8.0,
      priority: 'maintain-framerate',
      includeAudio: true,
    },
  },
  {
    id: 'ultra',
    label: 'Netteté maximale',
    summary: '1440p · 30 fps · Texte & détails fins',
    config: {
      preset: 'ultra',
      resolution: '1440p',
      frameRate: 30,
      maxBitrateMbps: 12.0,
      priority: 'maintain-resolution',
      includeAudio: true,
    },
  },
];

export const DEFAULT_QUALITY_CONFIG: StreamQualityConfig = QUALITY_PRESETS[1].config;

export function formatQualityLabel(config: StreamQualityConfig): string {
  return `${config.resolution} · ${config.frameRate} fps · ${config.maxBitrateMbps.toFixed(1)} Mbps`;
}

export interface ActiveRoomSummary {
  roomId: string;
  qualityLabel: string;
  viewerCount: number;
  createdAt: number;
}

export interface StreamTelemetry {
  width: number;
  height: number;
  fps: number;
  bitrateMbps: number;
  rttMs: number | null;
}

export type StreamMode = 'idle' | 'broadcasting' | 'watching';

export type PeerStatus = 'disconnected' | 'waiting' | 'connecting' | 'connected';

export type TransportMode = 'p2p' | 'relay';
