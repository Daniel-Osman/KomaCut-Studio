import type { MangaPageItem, SpreadSettings, SubtitleCue } from '../types/manga';

export const DEMO_FILENAME_LIST = `<files names
• Berserk - 001 (v01) - p010.jpg
• Berserk - 001 (v01) - p005.jpg
• Berserk - 001 (v01) - p008.jpg
• Berserk - 001 (v01) - p009.jpg
/>`;

export const DEMO_SCRIPT_TEXT = `<substitute
[Page 01]
فِي ظُلْمَةِ اللَّيْلِ وَبِجِوَارِ نَارٍ مُشْتَعِلَةٍ، يَقَعُ غَاتْس فِي مَصْيَدَةِ امْرَأَةٍ غَامِضَةٍ تَتَحَوَّلُ فَجْأَةً إِلَى مَسْخٍ مُرْعِبٍ.
يُطْبِقُ الْمَسْخُ أَطْرَافَهُ الْمُتَوَحِّشَةَ عَلَى جَسَدِهِ، وَيَفْتَحُ فَكًّا مَمْلُوءًا بِالْأَنْيَابِ الْحَادَّةِ لِالْتِهَامِهِ.
[Page 02]
يَصْرُخُ الْوَحْشُ بِأَنَّهُ قَدْ سَقَطَ فِي الْفَخِّ، وَيَلْتَفُّ لِسَانُهُ الطَّوِيلُ حَوْلَ عُنُقِ غَاتْس قَبْلَ الضَّرْبَةِ الْقَاضِيَةِ.
لَكِنَّ غَاتْس يَبْتَسِمُ بِبُرُودٍ مُؤَكِّدًا أَنَّ الْوَحْشَ هُوَ مَنْ وَقَعَ فِي الْمَصْيَدَةِ، ثُمَّ يَغْرِزُ ذِرَاعَهُ الْحَدِيدِيَّةَ دَاخِلَ فَكَّيْهِ.
[Page 03]
يَدَوِّي انْفِجَارٌ عَنِيفٌ فِي أَرْجَاءِ الْغَابَةِ الْجَبَلِيَّةِ تَحْتَ ضَوْءِ الْهِلَالِ الشَّاحِبِ.
يَلْتَحِفُ غَاتْس بِعَبَاءَتِهِ السَّوْدَاءِ وَيَمْضِي فِي طَرِيقِهِ بِصَمْتٍ، تَارِكًا أَشْلَاءَ الْمَسْخِ تَحْتَرِقُ خَلْفَهُ.
[Page 04]
مَعَ إِطْلَالَةِ النَّهَارِ، يَتَقَدَّمُ غَاتْس نَحْوَ مَدِينَةٍ مُحَصَّنَةٍ تَقْبَعُ وَسَطَ السُّهُولِ الْمَفْتُوحَةِ.
يَعْبُرُ بَوَّابَتَهَا الْمُزْدَحِمَةَ بِالْعَرَبَاتِ وَالْحُرَّاسِ، رَامِقًا بِصَمْتٍ مُتَسَوِّلًا عَاجِزًا يَجْلِسُ عَلَى قَارِعَةِ الطَّرِيقِ.
/>`;

export const DEMO_AUDIO_URL = '/assets/aistudio/voice_over_for_the_four_pages_ae03d1fd.mp3';

export const DEFAULT_SPREAD_SETTINGS: SpreadSettings = {
  staggerDelay: 2.2,
  transDuration: 0.85,
  fallbackPageDuration: 8.0,
  autoWideSpreads: true,
  showSubtitles: true,
  subtitleFontSize: 34,
  showColumnBadges: true,
  subtitleStyle: 'box',
  pageTurnSfx: 'paper',
  pageTurnSfxVolume: 0.35,
  bgmFadeInSec: 1.5,
  bgmFadeOutSec: 2.5,
  motionBlur: 1.0,
  smoothScroll: true,
};

function createMangaSceneSvg(
  pageNumber: number,
  title: string,
  panels: [string, string, string],
  accent: string
): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="1358" viewBox="0 0 960 1358">
  <defs>
    <pattern id="screentone-${pageNumber}" x="0" y="0" width="8" height="8" patternUnits="userSpaceOnUse">
      <circle cx="2" cy="2" r="1.2" fill="#18181b" opacity="0.28"/>
      <circle cx="6" cy="6" r="0.9" fill="#18181b" opacity="0.18"/>
    </pattern>
    <linearGradient id="sky-${pageNumber}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#09090b"/>
      <stop offset="100%" stop-color="#27272a"/>
    </linearGradient>
  </defs>

  <!-- Manga Paper Base -->
  <rect width="960" height="1358" fill="#f4f3ef"/>
  <rect x="18" y="18" width="924" height="1322" fill="none" stroke="#09090b" stroke-width="6"/>

  <!-- Top Wide Panel -->
  <rect x="34" y="34" width="892" height="410" fill="url(#sky-${pageNumber})" stroke="#09090b" stroke-width="7"/>
  <rect x="34" y="34" width="892" height="410" fill="url(#screentone-${pageNumber})"/>
  <line x1="34" y1="444" x2="926" y2="34" stroke="#ffffff" stroke-opacity="0.06" stroke-width="2"/>
  <circle cx="810" cy="120" r="46" fill="${accent}" opacity="0.85"/>
  <text x="64" y="110" fill="#a1a1aa" font-family="sans-serif" font-size="22" font-weight="700" letter-spacing="2">BERSERK · DEMO PAGE ${String(pageNumber).padStart(2, '0')}</text>
  <text x="64" y="168" fill="#ffffff" font-family="sans-serif" font-size="38" font-weight="800">${title}</text>
  <text x="64" y="395" fill="#e4e4e7" font-family="sans-serif" font-size="24" font-weight="600">${panels[0]}</text>

  <!-- Middle Left Panel -->
  <rect x="34" y="466" width="434" height="420" fill="#e4e4e0" stroke="#09090b" stroke-width="7"/>
  <rect x="34" y="466" width="434" height="420" fill="url(#screentone-${pageNumber})"/>
  <path d="M80 820 L250 540 L420 820 Z" fill="#18181b" opacity="0.88"/>
  <text x="251" y="852" fill="#09090b" font-family="sans-serif" font-size="21" font-weight="800" text-anchor="middle">${panels[1]}</text>

  <!-- Middle Right Panel -->
  <rect x="492" y="466" width="434" height="420" fill="#18181b" stroke="#09090b" stroke-width="7"/>
  <rect x="520" y="500" width="378" height="280" fill="#27272a" stroke="#52525b" stroke-width="2"/>
  <text x="709" y="646" fill="${accent}" font-family="sans-serif" font-size="26" font-weight="800" text-anchor="middle">PANEL 02</text>
  <text x="709" y="840" fill="#d4d4d8" font-family="sans-serif" font-size="20" font-weight="700" text-anchor="middle">SCROLLING BLUR TARGET ZONE</text>

  <!-- Bottom Climax Panel -->
  <rect x="34" y="908" width="892" height="414" fill="#09090b" stroke="#09090b" stroke-width="7"/>
  <rect x="34" y="908" width="892" height="414" fill="url(#screentone-${pageNumber})"/>
  <rect x="64" y="942" width="160" height="36" fill="${accent}"/>
  <text x="144" y="967" fill="#ffffff" font-family="sans-serif" font-size="18" font-weight="800" text-anchor="middle">PANEL 03</text>
  <text x="480" y="1125" fill="#ffffff" font-family="sans-serif" font-size="34" font-weight="800" text-anchor="middle">${panels[2]}</text>
  <text x="480" y="1280" fill="#71717a" font-family="sans-serif" font-size="20" font-weight="600" text-anchor="middle">Page ${pageNumber} completes vertical pan</text>
</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function createDemoPages(): MangaPageItem[] {
  return [
    {
      id: 'demo-page-1',
      name: 'Berserk - 001 (v01) - p010.jpg',
      url: createMangaSceneSvg(
        1,
        'Campfire Ambush',
        ['By the fire, the woman transforms', 'Jaws of the apostle close in', 'Guts caught in the demon grip'],
        '#dc2626'
      ),
      width: 960,
      height: 1358,
      spreadMode: 'auto',
      cameraPreset: 'scroll',
      // Sample feathered elliptical blur box demonstrating soft YouTube censorship tracking
      blurs: [
        {
          id: 'demo-blur-1',
          x: 0.54,
          y: 0.37,
          w: 0.39,
          h: 0.21,
          style: 'gaussian',
          shape: 'ellipse',
          feather: 14,
          intensity: 18,
          label: 'Sample Feathered Blur',
        },
      ],
    },
    {
      id: 'demo-page-2',
      name: 'Berserk - 001 (v01) - p005.jpg',
      url: createMangaSceneSvg(
        2,
        'The Hidden Cannon',
        ['The monster taunts before the strike', 'Guts smiles with cold resolve', 'Iron arm thrust inside its jaws'],
        '#d97706'
      ),
      width: 960,
      height: 1358,
      spreadMode: 'auto',
      cameraPreset: 'zoom-in',
      zoomFocus: { x: 0.5, y: 0.55, scale: 1.16 },
      blurs: [],
    },
    {
      id: 'demo-page-3',
      name: 'Berserk - 001 (v01) - p008.jpg',
      url: createMangaSceneSvg(
        3,
        'Blast Under the Crescent Moon',
        ['A violent blast shakes the mountain forest', 'Flames consume the demon remains', 'The Black Swordsman walks on in silence'],
        '#3b82f6'
      ),
      width: 960,
      height: 1358,
      spreadMode: 'auto',
      cameraPreset: 'climax-shake',
      blurs: [],
    },
    {
      id: 'demo-page-4',
      name: 'Berserk - 001 (v01) - p009.jpg',
      url: createMangaSceneSvg(
        4,
        'Gates of the Fortified Town',
        ['At dawn, a walled town rises in the plains', 'Carriages and guards crowd the gate', 'A silent glance at a roadside beggar'],
        '#16a34a'
      ),
      width: 960,
      height: 1358,
      spreadMode: 'auto',
      cameraPreset: 'scroll',
      blurs: [],
    },
  ];
}

/**
 * Pre-aligned cue timestamps matched to the 60.52s Arabic voice-over attachment
 * so the demo plays in sync out of the box.
 */
export function createDemoAlignedCues(): SubtitleCue[] {
  return [
    {
      id: 'cue-1',
      pageNumber: 1,
      text: 'فِي ظُلْمَةِ اللَّيْلِ وَبِجِوَارِ نَارٍ مُشْتَعِلَةٍ، يَقَعُ غَاتْس فِي مَصْيَدَةِ امْرَأَةٍ غَامِضَةٍ تَتَحَوَّلُ فَجْأَةً إِلَى مَسْخٍ مُرْعِبٍ.',
      isRtl: true,
      startSec: 0.0,
      endSec: 8.1,
    },
    {
      id: 'cue-2',
      pageNumber: 1,
      text: 'يُطْبِقُ الْمَسْخُ أَطْرَافَهُ الْمُتَوَحِّشَةَ عَلَى جَسَدِهِ، وَيَفْتَحُ فَكًّا مَمْلُوءًا بِالْأَنْيَابِ الْحَادَّةِ لِالْتِهَامِهِ.',
      isRtl: true,
      startSec: 8.1,
      endSec: 16.0,
    },
    {
      id: 'cue-3',
      pageNumber: 2,
      text: 'يَصْرُخُ الْوَحْشُ بِأَنَّهُ قَدْ سَقَطَ فِي الْفَخِّ، وَيَلْتَفُّ لِسَانُهُ الطَّوِيلُ حَوْلَ عُنُقِ غَاتْس قَبْلَ الضَّرْبَةِ الْقَاضِيَةِ.',
      isRtl: true,
      startSec: 16.0,
      endSec: 23.8,
    },
    {
      id: 'cue-4',
      pageNumber: 2,
      text: 'لَكِنَّ غَاتْس يَبْتَسِمُ بِبُرُودٍ مُؤَكِّدًا أَنَّ الْوَحْشَ هُوَ مَنْ وَقَعَ فِي الْمَصْيَدَةِ، ثُمَّ يَغْرِزُ ذِرَاعَهُ الْحَدِيدِيَّةَ دَاخِلَ فَكَّيْهِ.',
      isRtl: true,
      startSec: 23.8,
      endSec: 32.5,
    },
    {
      id: 'cue-5',
      pageNumber: 3,
      text: 'يَدَوِّي انْفِجَارٌ عَنِيفٌ فِي أَرْجَاءِ الْغَابَةِ الْجَبَلِيَّةِ تَحْتَ ضَوْءِ الْهِلَالِ الشَّاحِبِ.',
      isRtl: true,
      startSec: 32.5,
      endSec: 39.0,
    },
    {
      id: 'cue-6',
      pageNumber: 3,
      text: 'يَلْتَحِفُ غَاتْس بِعَبَاءَتِهِ السَّوْدَاءِ وَيَمْضِي فِي طَرِيقِهِ بِصَمْتٍ، تَارِكًا أَشْلَاءَ الْمَسْخِ تَحْتَرِقُ خَلْفَهُ.',
      isRtl: true,
      startSec: 39.0,
      endSec: 46.8,
    },
    {
      id: 'cue-7',
      pageNumber: 4,
      text: 'مَعَ إِطْلَالَةِ النَّهَارِ، يَتَقَدَّمُ غَاتْس نَحْوَ مَدِينَةٍ مُحَصَّنَةٍ تَقْبَعُ وَسَطَ السُّهُولِ الْمَفْتُوحَةِ.',
      isRtl: true,
      startSec: 46.8,
      endSec: 53.6,
    },
    {
      id: 'cue-8',
      pageNumber: 4,
      text: 'يَعْبُرُ بَوَّابَتَهَا الْمُزْدَحِمَةَ بِالْعَرَبَاتِ وَالْحُرَّاسِ، رَامِقًا بِصَمْتٍ مُتَسَوِّلًا عَاجِزًا يَجْلِسُ عَلَى قَارِعَةِ الطَّرِيقِ.',
      isRtl: true,
      startSec: 53.6,
      endSec: 60.52,
    },
  ];
}
