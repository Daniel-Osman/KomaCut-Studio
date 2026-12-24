export type BlurStyle = 'gaussian' | 'mosaic' | 'dark';
export type BlurShape = 'rect' | 'ellipse' | 'brush';

export interface BlurPoint {
  x: number;
  y: number;
}

export interface BlurRegion {
  id: string;
  /** Normalized 0..1 coordinates relative to the source manga page image */
  x: number;
  y: number;
  w: number;
  h: number;
  style: BlurStyle;
  intensity: number; // 1..40 (blur px or pixel block size)
  shape?: BlurShape; // defaults to 'rect'
  feather?: number; // 0..30 edge softness in px (at 1080p scale)
  points?: BlurPoint[]; // normalized 0..1 stroke points when shape === 'brush'
  label?: string;
}

export type PageSpreadMode = 'auto' | 'two-column' | 'wide';
export type CameraPreset = 'scroll' | 'zoom-in' | 'hold-panel' | 'climax-shake';
export type SubtitleStylePreset = 'box' | 'outline' | 'glow' | 'karaoke';
export type PageTurnSfxPreset = 'none' | 'paper' | 'whoosh';

export interface ZoomFocus {
  x: number; // 0..1
  y: number; // 0..1
  scale: number; // 1.0..1.6
}

export interface MangaPageItem {
  id: string;
  name: string;
  url: string;
  blobKey?: string;
  width: number;
  height: number;
  spreadMode: PageSpreadMode;
  cameraPreset?: CameraPreset;
  zoomFocus?: ZoomFocus;
  blurs: BlurRegion[];
  /** Explicit [Page N] script block binding for 1:1 storyboard sync (null/undefined = auto sequential) */
  scriptBlockNumber?: number | null;
  /** Skip divider/cover/credits scan from playback & export while keeping it in storyboard */
  excluded?: boolean;
  /** Names of source scans stitched together into this wide spread */
  stitchedSourceNames?: string[];
}

export interface SubtitleCue {
  id: string;
  pageNumber: number; // 1-based page index matching [Page 01]
  text: string;
  isRtl: boolean;
  startSec: number;
  endSec: number;
}

export interface ParsedPageScript {
  pageNumber: number;
  lines: string[];
  isRtl: boolean;
}

export interface SpreadSettings {
  staggerDelay: number;       // seconds between right & left page entry when unsynced/overlap
  transDuration: number;      // slide-in / slide-out transition seconds
  fallbackPageDuration: number; // used when no audio/cues exist
  autoWideSpreads: boolean;   // expand landscape spreads to full 1920x1080
  showSubtitles: boolean;
  subtitleFontSize: number;   // px at 1080p reference height (e.g. 34)
  showColumnBadges: boolean;
  subtitleStyle?: SubtitleStylePreset;
  pageTurnSfx?: PageTurnSfxPreset;
  pageTurnSfxVolume?: number; // 0..1
  bgmFadeInSec?: number;      // 0..8
  bgmFadeOutSec?: number;     // 0..10
  motionBlur?: number;        // 0 = off, 0.5 = 90deg subtle, 1.0 = 180deg cinema shutter
  smoothScroll?: boolean;     // smooth S-curve easing for vertical/wide camera pans
}

export type PageSlot = 'right' | 'left' | 'wide';

export interface PageWindow {
  pageId: string;
  pageIndex: number;
  slot: PageSlot;
  pairIndex: number;
  enterStart: number;
  scrollStart: number;
  scrollEnd: number;
  exitEnd: number;
}

export interface PageTransform {
  visible: boolean;
  x: number;
  y: number;
  drawW: number;
  drawH: number;
  clipX: number;
  clipY: number;
  clipW: number;
  clipH: number;
  opacity: number;
}

export interface AudioTrackInfo {
  name: string;
  url: string;
  blobKey?: string;
  mimeType: string;
  durationSec: number;
  sampleRate: number;
  peaks: number[]; // normalized 0..1 waveform peaks for timeline canvas
  isDemo?: boolean;
}

export interface BgmTrackInfo {
  name: string;
  url: string;
  blobKey?: string;
  mimeType: string;
  durationSec: number;
  volume: number; // 0..1 (e.g., 0.35)
  autoDuck: boolean;
}

export interface YouTubeChapter {
  timecode: string;
  startSec: number;
  title: string;
}

export interface YouTubePackage {
  title: string;
  description: string;
  chapters: YouTubeChapter[];
  chaptersText: string;
  tags: string[];
}
