import { Volume2, VolumeX, Zap, SlidersHorizontal, Check } from 'lucide-react';
import {
  DegradationPriority,
  QUALITY_PRESETS,
  RESOLUTION_DIMENSIONS,
  ResolutionOption,
  StreamQualityConfig,
} from '../types/stream';

interface QualityPanelProps {
  config: StreamQualityConfig;
  onChange: (next: StreamQualityConfig) => void;
  isLiveBroadcast: boolean;
  onClose: () => void;
}

const RESOLUTIONS: ResolutionOption[] = ['480p', '720p', '1080p', '1440p'];
const FRAME_RATES: Array<15 | 30 | 60> = [15, 30, 60];

export function QualityPanel({ config, onChange, isLiveBroadcast, onClose }: QualityPanelProps) {
  const applyPreset = (presetConfig: StreamQualityConfig) => {
    onChange({ ...presetConfig });
  };

  const updateField = <K extends keyof StreamQualityConfig>(key: K, value: StreamQualityConfig[K]) => {
    onChange({
      ...config,
      preset: 'custom',
      [key]: value,
    });
  };

  return (
    <section
      aria-label="Configuration de la qualité du flux vidéo"
      className="bg-[#131822] border border-white/10 rounded-xl p-5 sm:p-6 transition-all"
    >
      <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-white/8">
        <div className="flex items-center gap-3">
          <SlidersHorizontal className="w-4 h-4 text-blue-400 shrink-0" />
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Configuration du flux vidéo
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              {isLiveBroadcast
                ? 'Les modifications sont appliquées instantanément sur la diffusion en cours.'
                : 'Ajustez la résolution, la fluidité et le débit avant ou pendant la diffusion.'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          className="px-3 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          Fermer
        </button>
      </div>

      {/* Quick Presets */}
      <div className="mt-5">
        <div className="text-xs font-medium text-slate-400 mb-3">
          Préréglages rapides
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {QUALITY_PRESETS.map((preset) => {
            const active = config.preset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => applyPreset(preset.config)}
                className={`text-left p-3.5 rounded-lg border transition-colors cursor-pointer ${
                  active
                    ? 'bg-blue-500/12 border-blue-500/60 text-white'
                    : 'bg-[#0E121A] border-white/8 text-slate-300 hover:border-white/20 hover:text-white'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold whitespace-nowrap">{preset.label}</span>
                  {active && <Check className="w-4 h-4 text-blue-400 shrink-0" />}
                </div>
                <div className="text-xs text-slate-400 mt-1">{preset.summary}</div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Granular Controls */}
      <div className="mt-6 pt-5 border-t border-white/8 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5">
        {/* Resolution */}
        <div>
          <label className="block text-xs font-medium text-slate-400 mb-2">
            Résolution
          </label>
          <div className="grid grid-cols-4 gap-1 p-1 bg-[#0B0E14] border border-white/8 rounded-lg">
            {RESOLUTIONS.map((res) => {
              const selected = config.resolution === res;
              return (
                <button
                  key={res}
                  type="button"
                  onClick={() => updateField('resolution', res)}
                  title={RESOLUTION_DIMENSIONS[res].label}
                  className={`py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    selected
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {res}
                </button>
              );
            })}
          </div>
        </div>

        {/* Frame rate */}
        <div>
          <label className="block text-xs font-medium text-slate-400 mb-2">
            Images par seconde
          </label>
          <div className="grid grid-cols-3 gap-1 p-1 bg-[#0B0E14] border border-white/8 rounded-lg">
            {FRAME_RATES.map((fps) => {
              const selected = config.frameRate === fps;
              return (
                <button
                  key={fps}
                  type="button"
                  onClick={() => updateField('frameRate', fps)}
                  className={`py-2 text-xs font-medium rounded-md transition-colors tabular-nums whitespace-nowrap cursor-pointer ${
                    selected
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {fps} fps
                </button>
              );
            })}
          </div>
        </div>

        {/* Bitrate slider */}
        <div>
          <div className="flex items-center justify-between text-xs mb-2">
            <label htmlFor="bitrate-range" className="font-medium text-slate-400">
              Débit maximal
            </label>
            <span className="font-mono tabular-nums text-slate-200 font-medium">
              {config.maxBitrateMbps.toFixed(1)} Mbps
            </span>
          </div>
          <div className="h-[42px] px-3 flex items-center bg-[#0B0E14] border border-white/8 rounded-lg">
            <input
              id="bitrate-range"
              type="range"
              min={1}
              max={15}
              step={0.5}
              value={config.maxBitrateMbps}
              onChange={(e) => updateField('maxBitrateMbps', Number(e.target.value))}
              className="w-full studio-slider"
            />
          </div>
        </div>

        {/* Latency vs Detail + Audio */}
        <div className="flex flex-col justify-between gap-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-400">Priorité &amp; Audio</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() =>
                updateField(
                  'priority',
                  (config.priority === 'maintain-framerate'
                    ? 'maintain-resolution'
                    : 'maintain-framerate') as DegradationPriority
                )
              }
              className="flex-1 h-[42px] px-3 flex items-center justify-center gap-1.5 bg-[#0B0E14] hover:bg-white/5 border border-white/8 rounded-lg text-xs font-medium text-slate-200 transition-colors whitespace-nowrap cursor-pointer"
              title="Choisir entre fluidité (latence minimale) ou netteté de l'image"
            >
              <Zap className="w-3.5 h-3.5 text-blue-400 shrink-0" />
              <span>
                {config.priority === 'maintain-framerate' ? 'Latence min.' : 'Netteté texte'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => updateField('includeAudio', !config.includeAudio)}
              disabled={isLiveBroadcast}
              title={
                isLiveBroadcast
                  ? "L'audio se configure avant de lancer la diffusion"
                  : 'Inclure le son système lors du partage'
              }
              className={`h-[42px] px-3 flex items-center justify-center gap-1.5 border rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                isLiveBroadcast
                  ? 'opacity-50 cursor-not-allowed bg-[#0B0E14] border-white/8 text-slate-400'
                  : config.includeAudio
                  ? 'bg-blue-500/15 border-blue-500/50 text-blue-200 cursor-pointer'
                  : 'bg-[#0B0E14] border-white/8 text-slate-400 hover:text-slate-200 cursor-pointer'
              }`}
            >
              {config.includeAudio ? (
                <Volume2 className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <VolumeX className="w-3.5 h-3.5 shrink-0" />
              )}
              <span>Audio</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
