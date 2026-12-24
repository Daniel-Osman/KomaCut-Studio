import { useEffect, useMemo, useRef, useState } from 'react';
import { Gauge, Pause, Play, RotateCcw, Volume2, VolumeX } from 'lucide-react';
import type {
  AudioTrackInfo,
  BgmTrackInfo,
  MangaPageItem,
  PageTurnSfxPreset,
  PageWindow,
  SpreadSettings,
  SubtitleCue,
  SubtitleStylePreset,
} from '../types/manga';
import { buildBakedPageCache, renderStageFrame } from '../utils/canvasRenderer';
import { formatTimecode } from '../utils/parsers';
import { extractPageTurnTriggerTimes, playSfxInBrowser } from '../utils/sfxSynth';
import { computeBgmFadeMultiplier } from '../utils/subtitleHelper';
import { getActiveCueAtTime } from '../utils/timeline';

interface PreviewStagePanelProps {
  isActive?: boolean;
  pages: MangaPageItem[];
  windows: PageWindow[];
  cues: SubtitleCue[];
  totalDuration: number;
  settings: SpreadSettings;
  audioInfo: AudioTrackInfo | null;
  bgmInfo: BgmTrackInfo | null;
  imageCache: Map<string, HTMLImageElement>;
  imagesVersion: number;
  onChangeSettings: (patch: Partial<SpreadSettings>) => void;
  initialTimeSec?: number;
  initialSpeed?: number;
  seekRequest?: { time: number; nonce: number } | null;
  onUiStateChange?: (patch: { previewTimeSec?: number; previewSpeed?: number }) => void;
}

const PREVIEW_SPEED_OPTIONS = [1, 1.5, 2, 3, 4] as const;

export function PreviewStagePanel({
  isActive = true,
  pages,
  windows,
  cues,
  totalDuration,
  settings,
  audioInfo,
  bgmInfo,
  imageCache,
  imagesVersion,
  onChangeSettings,
  initialTimeSec = 0,
  initialSpeed = 1,
  seekRequest = null,
  onUiStateChange,
}: PreviewStagePanelProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const bgmAudioRef = useRef<HTMLAudioElement>(null);
  const sfxAudioCtxRef = useRef<AudioContext | null>(null);
  const lastAppliedSeekNonceRef = useRef<number>(-1);

  const [isPlaying, setIsPlaying] = useState(false);
  const [simTime, setSimTime] = useState(initialTimeSec);
  const [isMuted, setIsMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(initialSpeed);

  const simTimeRef = useRef(initialTimeSec);
  const lastRafRef = useRef<number>(performance.now());
  const lastUiReportRef = useRef<number>(0);
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;

  const bakedCache = useMemo(
    () => buildBakedPageCache(pages, imageCache),
    [pages, imageCache, imagesVersion]
  );

  const sfxTriggerTimes = useMemo(
    () => extractPageTurnTriggerTimes(windows, totalDuration),
    [windows, totalDuration]
  );

  const applyPlaybackRate = (rate: number) => {
    if (audioRef.current) audioRef.current.playbackRate = rate;
    if (bgmAudioRef.current) bgmAudioRef.current.playbackRate = rate;
  };

  useEffect(() => {
    applyPlaybackRate(playbackRate);
  }, [playbackRate, audioInfo, bgmInfo]);

  const updateBgmDucking = (t: number) => {
    const bgmEl = bgmAudioRef.current;
    if (!bgmEl || !bgmInfo) return;
    const activeCue = getActiveCueAtTime(cues, t);
    const baseTarget =
      bgmInfo.autoDuck && activeCue ? Math.max(0.03, bgmInfo.volume * 0.25) : bgmInfo.volume;
    const fadeMult = computeBgmFadeMultiplier(
      t,
      totalDuration,
      settings.bgmFadeInSec ?? 0,
      settings.bgmFadeOutSec ?? 0
    );
    bgmEl.volume = Math.max(0, Math.min(1, baseTarget * fadeMult));
    bgmEl.muted = isMuted;
  };

  const paintAtTime = (t: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    renderStageFrame(
      ctx,
      canvas.width,
      canvas.height,
      t,
      pages,
      windows,
      cues,
      settings,
      imageCache,
      bakedCache
    );
  };

  useEffect(() => {
    if (isActive) return;
    if (audioRef.current && !audioRef.current.paused) audioRef.current.pause();
    if (bgmAudioRef.current && !bgmAudioRef.current.paused) bgmAudioRef.current.pause();
    setIsPlaying(false);
  }, [isActive]);

  useEffect(() => {
    if (!isActive) return;
    paintAtTime(simTimeRef.current);
    updateBgmDucking(simTimeRef.current);
  });

  // Respond to external jump requests (e.g. from Voice Sync Cue Jump button)
  useEffect(() => {
    if (!seekRequest || seekRequest.nonce === lastAppliedSeekNonceRef.current) return;
    lastAppliedSeekNonceRef.current = seekRequest.nonce;
    const clamped = Math.max(0, Math.min(totalDuration, seekRequest.time));
    simTimeRef.current = clamped;
    setSimTime(clamped);
    if (audioRef.current && audioInfo) {
      audioRef.current.currentTime = Math.min(clamped, Math.max(0, audioInfo.durationSec - 0.05));
    }
    if (bgmAudioRef.current && bgmInfo && bgmInfo.durationSec > 0) {
      bgmAudioRef.current.currentTime = clamped % bgmInfo.durationSec;
      updateBgmDucking(clamped);
    }
    paintAtTime(clamped);
  }, [seekRequest, totalDuration, audioInfo, bgmInfo]);

  useEffect(() => {
    if (!isPlaying || !isActive) return;

    let rafId = 0;
    lastRafRef.current = performance.now();

    const loop = (now: number) => {
      const dt = Math.min(0.1, (now - lastRafRef.current) / 1000);
      lastRafRef.current = now;

      if (isPlayingRef.current) {
        const audio = audioRef.current;
        const bgmEl = bgmAudioRef.current;
        const rate = playbackRateRef.current;
        const prevTime = simTimeRef.current;
        let nextTime = prevTime;

        if (audio && audioInfo && !audio.paused && !audio.ended) {
          if (Math.abs(audio.playbackRate - rate) > 0.01) {
            audio.playbackRate = rate;
          }
          nextTime = audio.currentTime;
        } else {
          nextTime += dt * rate;
          if (nextTime >= totalDuration) {
            nextTime = 0;
            if (audio && audioInfo) {
              audio.currentTime = 0;
              audio.playbackRate = rate;
              audio.play().catch(() => {});
            }
            if (bgmEl && bgmInfo) {
              bgmEl.currentTime = 0;
              bgmEl.playbackRate = rate;
              bgmEl.play().catch(() => {});
            }
          }
        }

        // Fire subtle page-turn SFX when playback crosses a beat enterStart
        if (
          !isMuted &&
          settings.pageTurnSfx &&
          settings.pageTurnSfx !== 'none' &&
          nextTime > prevTime &&
          nextTime - prevTime < 0.35
        ) {
          const crossed = sfxTriggerTimes.some((trig) => trig > prevTime && trig <= nextTime);
          if (crossed && sfxAudioCtxRef.current) {
            playSfxInBrowser(
              sfxAudioCtxRef.current,
              settings.pageTurnSfx,
              settings.pageTurnSfxVolume ?? 0.35
            );
          }
        }

        simTimeRef.current = nextTime;
        setSimTime(nextTime);
        updateBgmDucking(nextTime);

        if (onUiStateChange && now - lastUiReportRef.current >= 450) {
          lastUiReportRef.current = now;
          onUiStateChange({ previewTimeSec: Number(nextTime.toFixed(2)) });
        }
      }

      paintAtTime(simTimeRef.current);
      if (isPlayingRef.current) {
        rafId = requestAnimationFrame(loop);
      }
    };

    rafId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafId);
  }, [
    isPlaying,
    isActive,
    isMuted,
    pages,
    windows,
    cues,
    totalDuration,
    settings,
    audioInfo,
    bgmInfo,
    imagesVersion,
    sfxTriggerTimes,
  ]);

  const handleTogglePlay = async () => {
    const audio = audioRef.current;
    const bgmEl = bgmAudioRef.current;

    if (!sfxAudioCtxRef.current && typeof AudioContext !== 'undefined') {
      sfxAudioCtxRef.current = new AudioContext();
    }
    if (sfxAudioCtxRef.current?.state === 'suspended') {
      sfxAudioCtxRef.current.resume().catch(() => {});
    }

    if (isPlaying) {
      setIsPlaying(false);
      if (audio) audio.pause();
      if (bgmEl) bgmEl.pause();
      onUiStateChange?.({ previewTimeSec: Number(simTimeRef.current.toFixed(2)) });
    } else {
      setIsPlaying(true);
      applyPlaybackRate(playbackRate);
      if (audio && audioInfo) {
        audio.currentTime = Math.min(simTimeRef.current, Math.max(0, audioInfo.durationSec - 0.05));
        audio.muted = isMuted;
        audio.play().catch(() => {});
      }
      if (bgmEl && bgmInfo) {
        bgmEl.currentTime = bgmInfo.durationSec > 0 ? simTimeRef.current % bgmInfo.durationSec : 0;
        updateBgmDucking(simTimeRef.current);
        bgmEl.play().catch(() => {});
      }
    }
  };

  const handleRestart = async () => {
    simTimeRef.current = 0;
    setSimTime(0);
    onUiStateChange?.({ previewTimeSec: 0 });
    applyPlaybackRate(playbackRate);
    if (audioRef.current && audioInfo) {
      audioRef.current.currentTime = 0;
      if (isPlaying) audioRef.current.play().catch(() => {});
    }
    if (bgmAudioRef.current && bgmInfo) {
      bgmAudioRef.current.currentTime = 0;
      updateBgmDucking(0);
      if (isPlaying) bgmAudioRef.current.play().catch(() => {});
    }
    paintAtTime(0);
  };

  const handleScrub = (val: number) => {
    const next = Math.max(0, Math.min(totalDuration, val));
    simTimeRef.current = next;
    setSimTime(next);
    onUiStateChange?.({ previewTimeSec: Number(next.toFixed(2)) });
    if (audioRef.current && audioInfo) {
      audioRef.current.currentTime = Math.min(next, Math.max(0, audioInfo.durationSec - 0.05));
    }
    if (bgmAudioRef.current && bgmInfo && bgmInfo.durationSec > 0) {
      bgmAudioRef.current.currentTime = next % bgmInfo.durationSec;
      updateBgmDucking(next);
    }
    paintAtTime(next);
  };

  const toggleMute = () => {
    const next = !isMuted;
    setIsMuted(next);
    if (audioRef.current) audioRef.current.muted = next;
    if (bgmAudioRef.current) bgmAudioRef.current.muted = next;
  };

  return (
    <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-5 p-6">
      {audioInfo && <audio ref={audioRef} src={audioInfo.url} preload="auto" />}
      {bgmInfo && <audio ref={bgmAudioRef} src={bgmInfo.url} loop preload="auto" />}

      {/* Main 1920x1080 YouTube Stage Canvas */}
      <div className="mx-auto w-full max-w-[1160px] overflow-hidden rounded-xl border border-zinc-800 bg-black shadow-2xl">
        <canvas
          ref={canvasRef}
          width={1920}
          height={1080}
          data-testid="studio-preview-canvas"
          data-playing={isPlaying ? 'true' : 'false'}
          data-speed={String(playbackRate)}
          className="aspect-video w-full block bg-[#050507]"
        />
      </div>

      {/* Transport & Spread Controls */}
      <div className="mx-auto flex w-full max-w-[1160px] flex-col gap-4 rounded-xl border border-zinc-800 bg-[#111114] p-4">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleTogglePlay}
            className="inline-flex items-center gap-2 rounded-lg bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 transition-colors hover:bg-zinc-300 whitespace-nowrap shrink-0"
          >
            {isPlaying ? (
              <Pause className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{isPlaying ? 'Pause' : 'Play Preview'}</span>
          </button>

          <button
            type="button"
            onClick={handleRestart}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Restart</span>
          </button>

          {/* Fast Preview Speed Switcher */}
          <div
            role="group"
            aria-label="Preview playback speed"
            className="inline-flex items-center gap-0.5 rounded-lg border border-zinc-700 bg-zinc-950 p-0.5 shrink-0"
          >
            <span className="inline-flex items-center gap-1 pl-2 pr-1 text-[11px] text-zinc-400">
              <Gauge className="h-3 w-3 text-red-400" aria-hidden="true" />
            </span>
            {PREVIEW_SPEED_OPTIONS.map((rate) => {
              const active = playbackRate === rate;
              return (
                <button
                  key={rate}
                  type="button"
                  aria-label={`Set preview speed to ${rate}x`}
                  aria-pressed={active}
                  onClick={() => {
                    setPlaybackRate(rate);
                    onUiStateChange?.({ previewSpeed: rate });
                  }}
                  className={`rounded-md px-2 py-1 font-mono-num text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-red-600 text-white'
                      : 'text-zinc-300 hover:bg-zinc-800 hover:text-white'
                  }`}
                >
                  {rate}x
                </button>
              );
            })}
          </div>

          <input
            type="range"
            aria-label="Preview timeline scrubber"
            min={0}
            max={Math.max(0.1, totalDuration)}
            step={0.05}
            value={simTime}
            onChange={(e) => handleScrub(Number(e.target.value))}
            className="min-w-[160px] flex-1 accent-red-600 cursor-pointer"
          />

          <span
            data-testid="preview-time-readout"
            className="font-mono-num text-xs text-zinc-300 whitespace-nowrap shrink-0"
          >
            {formatTimecode(simTime)} / {formatTimecode(totalDuration)}
          </span>

          {bgmInfo && (
            <span className="text-[11px] text-zinc-400 whitespace-nowrap shrink-0">
              BGM: {Math.round(bgmInfo.volume * 100)}%
              {bgmInfo.autoDuck ? ' · Auto-Duck' : ''}
            </span>
          )}

          {(audioInfo || bgmInfo) && (
            <button
              type="button"
              aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
              onClick={toggleMute}
              className="rounded-lg border border-zinc-700 bg-zinc-900 p-2 text-zinc-300 hover:bg-zinc-800"
            >
              {isMuted ? (
                <VolumeX className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Volume2 className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          )}
        </div>

        {/* Sliders & Toggles */}
        <div className="grid grid-cols-1 gap-4 border-t border-zinc-800 pt-4 sm:grid-cols-2 lg:grid-cols-5">
          <div className="flex flex-col gap-1.5">
            <div className="flex justify-between text-xs">
              <label htmlFor="stagger-slider" className="text-zinc-300 font-medium">
                Left Page Stagger
              </label>
              <span className="font-mono-num text-red-400">{settings.staggerDelay.toFixed(1)}s</span>
            </div>
            <input
              id="stagger-slider"
              type="range"
              min={0.5}
              max={5.0}
              step={0.25}
              value={settings.staggerDelay}
              onChange={(e) => onChangeSettings({ staggerDelay: Number(e.target.value) })}
              className="accent-red-600"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex justify-between text-xs">
              <label htmlFor="trans-slider" className="text-zinc-300 font-medium">
                Slide Speed
              </label>
              <span className="font-mono-num text-red-400">{settings.transDuration.toFixed(2)}s</span>
            </div>
            <input
              id="trans-slider"
              type="range"
              min={0.3}
              max={1.8}
              step={0.05}
              value={settings.transDuration}
              onChange={(e) => onChangeSettings({ transDuration: Number(e.target.value) })}
              className="accent-red-600"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex justify-between text-xs">
              <label htmlFor="subsize-slider" className="text-zinc-300 font-medium">
                Subtitle Size
              </label>
              <span className="font-mono-num text-red-400">{settings.subtitleFontSize}px</span>
            </div>
            <input
              id="subsize-slider"
              type="range"
              min={22}
              max={52}
              step={2}
              value={settings.subtitleFontSize}
              onChange={(e) => onChangeSettings({ subtitleFontSize: Number(e.target.value) })}
              className="accent-red-600"
            />
          </div>

          <label className="flex items-center gap-2.5 text-xs font-medium text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.showSubtitles}
              onChange={(e) => onChangeSettings({ showSubtitles: e.target.checked })}
              className="h-4 w-4 accent-red-600 rounded"
            />
            <span>Burn-in Subtitles</span>
          </label>

          <label className="flex items-center gap-2.5 text-xs font-medium text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.autoWideSpreads}
              onChange={(e) => onChangeSettings({ autoWideSpreads: e.target.checked })}
              className="h-4 w-4 accent-red-600 rounded"
            />
            <span>Auto Wide 16:9 Spreads</span>
          </label>
        </div>

        {/* Subtitle Style, Page-Turn SFX & BGM Fade Polish */}
        <div className="grid grid-cols-1 gap-4 border-t border-zinc-800/80 pt-4 sm:grid-cols-2 lg:grid-cols-5">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="subtitle-style-select" className="text-xs font-medium text-zinc-300">
              Subtitle Style
            </label>
            <select
              id="subtitle-style-select"
              value={settings.subtitleStyle || 'box'}
              onChange={(e) =>
                onChangeSettings({ subtitleStyle: e.target.value as SubtitleStylePreset })
              }
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
            >
              <option value="box">Cinema Dark Box</option>
              <option value="outline">Crisp Outline</option>
              <option value="glow">Crimson Glow</option>
              <option value="karaoke">Word Highlight</option>
            </select>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="page-sfx-select" className="text-xs font-medium text-zinc-300">
                Page-Turn SFX
              </label>
              <button
                type="button"
                disabled={(settings.pageTurnSfx || 'none') === 'none'}
                onClick={() => {
                  if (!sfxAudioCtxRef.current && typeof AudioContext !== 'undefined') {
                    sfxAudioCtxRef.current = new AudioContext();
                  }
                  if (sfxAudioCtxRef.current && settings.pageTurnSfx && settings.pageTurnSfx !== 'none') {
                    playSfxInBrowser(
                      sfxAudioCtxRef.current,
                      settings.pageTurnSfx,
                      settings.pageTurnSfxVolume ?? 0.35
                    );
                  }
                }}
                className="text-[11px] font-medium text-red-400 hover:text-red-300 disabled:opacity-40"
              >
                Test SFX
              </button>
            </div>
            <select
              id="page-sfx-select"
              value={settings.pageTurnSfx || 'none'}
              onChange={(e) =>
                onChangeSettings({ pageTurnSfx: e.target.value as PageTurnSfxPreset })
              }
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
            >
              <option value="none">None (Silent Cuts)</option>
              <option value="paper">Paper Page Turn</option>
              <option value="whoosh">Smooth Swoosh</option>
            </select>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex justify-between text-xs">
              <label htmlFor="sfx-vol-slider" className="text-zinc-300 font-medium">
                SFX Volume
              </label>
              <span className="font-mono-num text-red-400">
                {Math.round((settings.pageTurnSfxVolume ?? 0.35) * 100)}%
              </span>
            </div>
            <input
              id="sfx-vol-slider"
              type="range"
              min={0.05}
              max={1}
              step={0.05}
              disabled={(settings.pageTurnSfx || 'none') === 'none'}
              value={settings.pageTurnSfxVolume ?? 0.35}
              onChange={(e) => onChangeSettings({ pageTurnSfxVolume: Number(e.target.value) })}
              className="accent-red-600 disabled:opacity-40"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex justify-between text-xs">
              <label htmlFor="bgm-fade-in-slider" className="text-zinc-300 font-medium">
                BGM Fade In
              </label>
              <span className="font-mono-num text-red-400">
                {(settings.bgmFadeInSec ?? 1.5).toFixed(1)}s
              </span>
            </div>
            <input
              id="bgm-fade-in-slider"
              type="range"
              min={0}
              max={5}
              step={0.5}
              value={settings.bgmFadeInSec ?? 1.5}
              onChange={(e) => onChangeSettings({ bgmFadeInSec: Number(e.target.value) })}
              className="accent-red-600"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex justify-between text-xs">
              <label htmlFor="bgm-fade-out-slider" className="text-zinc-300 font-medium">
                BGM Fade Out
              </label>
              <span className="font-mono-num text-red-400">
                {(settings.bgmFadeOutSec ?? 2.5).toFixed(1)}s
              </span>
            </div>
            <input
              id="bgm-fade-out-slider"
              type="range"
              min={0}
              max={6}
              step={0.5}
              value={settings.bgmFadeOutSec ?? 2.5}
              onChange={(e) => onChangeSettings({ bgmFadeOutSec: Number(e.target.value) })}
              className="accent-red-600"
            />
          </div>
        </div>

        {/* Cinema Motion Smoothness (24/30fps Judder Removal) */}
        <div className="grid grid-cols-1 gap-4 border-t border-zinc-800/80 pt-4 sm:grid-cols-2 lg:grid-cols-5">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="motion-blur-select" className="text-xs font-medium text-zinc-300">
              Motion Blur (Shutter)
            </label>
            <select
              id="motion-blur-select"
              value={String(settings.motionBlur ?? 1.0)}
              onChange={(e) => onChangeSettings({ motionBlur: Number(e.target.value) })}
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
            >
              <option value="1">Cinema (180° Shutter)</option>
              <option value="0.5">Subtle (90° Shutter)</option>
              <option value="0">Off (Razor Crisp)</option>
            </select>
          </div>

          <label className="flex items-center gap-2.5 text-xs font-medium text-zinc-300 cursor-pointer sm:col-span-2 lg:col-span-2">
            <input
              type="checkbox"
              checked={settings.smoothScroll !== false}
              onChange={(e) => onChangeSettings({ smoothScroll: e.target.checked })}
              className="h-4 w-4 accent-red-600 rounded"
            />
            <span>Smooth S-Curve Scroll (eliminates linear pan stutter)</span>
          </label>
        </div>
      </div>
    </div>
  );
}
