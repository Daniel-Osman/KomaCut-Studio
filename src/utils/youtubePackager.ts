import type {
  MangaPageItem,
  SubtitleCue,
  YouTubeChapter,
  YouTubePackage,
} from '../types/manga';

export function formatYouTubeTimestamp(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function summarizeCueLabel(text: string, fallbackPageNum: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return `Page ${String(fallbackPageNum).padStart(2, '0')}`;
  const words = cleaned.split(' ');
  const slice = words.slice(0, 6).join(' ');
  return words.length > 6 ? `${slice}...` : slice;
}

export interface EpisodeChapterInput {
  title: string;
  startSec: number;
}

export function generateYouTubeChapters(
  cues: SubtitleCue[],
  pages: MangaPageItem[],
  episodeMarkers?: EpisodeChapterInput[]
): YouTubeChapter[] {
  if (episodeMarkers && episodeMarkers.length > 1) {
    return episodeMarkers.map((ep, idx) => {
      const startSec = idx === 0 ? 0 : Math.max(0, ep.startSec);
      return {
        timecode: formatYouTubeTimestamp(startSec),
        startSec,
        title: ep.title.trim() || `Episode ${idx + 1}`,
      };
    });
  }

  if (cues.length === 0) {
    return pages.map((p, idx) => ({
      timecode: formatYouTubeTimestamp(idx * 8),
      startSec: idx * 8,
      title: `Page ${String(idx + 1).padStart(2, '0')} · ${p.name.replace(/\.[^.]+$/, '')}`,
    }));
  }

  const seenPages = new Set<number>();
  const chapters: YouTubeChapter[] = [];

  for (const cue of cues) {
    if (seenPages.has(cue.pageNumber)) continue;
    seenPages.add(cue.pageNumber);
    const startSec = chapters.length === 0 ? 0 : cue.startSec;
    chapters.push({
      timecode: formatYouTubeTimestamp(startSec),
      startSec,
      title: summarizeCueLabel(cue.text, cue.pageNumber),
    });
  }

  return chapters;
}

export function buildYouTubePackage(
  pages: MangaPageItem[],
  cues: SubtitleCue[],
  customTitle?: string,
  episodeMarkers?: EpisodeChapterInput[]
): YouTubePackage {
  const chapters = generateYouTubeChapters(cues, pages, episodeMarkers);
  const chaptersText = chapters.map((c) => `${c.timecode} ${c.title}`).join('\n');

  const firstCue = cues[0]?.text || '';
  const isArabic = /[\u0600-\u06FF]/.test(firstCue);
  const isCompilation = Boolean(episodeMarkers && episodeMarkers.length > 1);

  const defaultTitle = isCompilation
    ? isArabic
      ? `ملخص كامل (${episodeMarkers!.length} حلقات مجمعة)`
      : `Full Compilation (${episodeMarkers!.length} Episodes)`
    : isArabic
      ? 'ملخص مانجا بيرسيرك — الفصل الأول (سرد صوتي كامل)'
      : `Manga Storytelling Recap (${pages.length} Pages)`;

  const title = (customTitle || defaultTitle).trim();
  const intro = isCompilation
    ? isArabic
      ? `تجميعة كاملة تضم ${episodeMarkers!.length} حلقات متتالية بالسرد الصوتي الكامل والترجمة.`
      : `Full narrated compilation combining ${episodeMarkers!.length} episodes into one video.`
    : isArabic
      ? 'قصة المانجا بالسرد الصوتي الكامل مع ترجمة عربية متزامنة.'
      : 'Full narrated manga storytelling episode with synchronized subtitles.';
  const chaptersHeader = isCompilation
    ? isArabic
      ? 'الحلقات:'
      : 'Episodes:'
    : isArabic
      ? 'الفصول:'
      : 'Chapters:';

  const description = `${intro}\n\n${chaptersHeader}\n${chaptersText}\n\n#manga #storytelling #anime`;
  const tags = isArabic
    ? ['مانجا', 'بيرسيرك', 'ملخص مانجا', 'قصة مانجا', 'انمي']
    : ['manga', 'manga recap', 'storytelling', 'anime'];

  return {
    title,
    description,
    chapters,
    chaptersText,
    tags,
  };
}
